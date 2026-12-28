// Pass one PickerScope from pickViaSelectionRoute to every tool. Field-by-field handoffs
// previously dropped vocalLock silently (#1300 FR 13); add constraints to this shape.

import type { JourneyWaypoint } from '../../../../music/journey-binding.js';
import * as library from '../../../../music/library.js';
import * as embeddings from '../../../../music/embeddings.js';
import { artistKey, filterPickerCandidates, trackKey } from '../../../../music/recency.js';
import type { VocalMode } from '../../../../music/show-filter.js';
import { restrictPickerCatalogue, readPickerEvidenceCohort } from './catalogue-cohort.js';
import { freshnessBiasedOrder } from '../../../../music/airing.js';
import { SEED_NOT_A_PICK_CLAUSE } from '../../../../util/pick-seed.js';
import { slim } from './slim.js';
import type { ArtistEpisodeSource } from '../../../../music/episode-source.js';
import { createSelectionAttempt } from './selection-attempt.js';
import { getSharedAcousticIndex, type IndexedAcousticRow } from '../../../../music/library-db/acoustic-index.js';
import { parseKeyRanges, parsePaceSpans } from '../../../../music/library-db/rows.js';
import { endingKeyFrom, openingKeyFrom } from '../../../../music/mix.js';
import { scoreSelection, type AcousticEvidence } from '../../../../music/selection-score.js';
import { composeSelection } from '../../../../music/selection-compose.js';
import type {
  PickerComparisonObservation, PickerEssentiaAudit, PickerSelectionObservation,
} from '../../../../observability/picker-audit.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { enrichEssentia, getEssentiaReader, lookupV2WithStatus, type EssentiaReader } from '../../../../music/essentia-evidence.js';
import { attachCompactMusicEvidence, attachCompleteMusicEvidence, attachMaximalMusicEvidence } from '../../../../music/music-evidence-profile.js';
import { readVerifiedModelProfiles } from '../../../../music/music-evidence-reader.js';
import { compareMusicalEvidence } from '../../../../music/musical-evidence-v2.js';
import { orderByArousalDirection, type EnergyDirection } from '../../../../music/direction-rank.js';
import { trajectoryEnabled, cachedPredecessor } from '../../../../music/trajectory-runtime.js';
import { trajectoryRankCandidates } from '../../../../music/trajectory-rank.js';
import { searchEligibleCohort } from '../../../../music/music-evidence-cohort.js';
import { logEvent } from '../../../../observability/events.js';
import type { LyricThemeCandidate } from '../../../../music/lyrics-theme-search.js';
import type { VerifiedAirplayContext } from '../../../../broadcast/dj-agent/verified-airplay-context.js';

type SeedFixture = { lookup: (id: string, kind: 'audio' | 'text') => any[]; audio: boolean; text: boolean };
const seedFixtureScope = new AsyncLocalStorage<SeedFixture>();
const acousticReaderFixture = new AsyncLocalStorage<
  (ids: readonly string[], timeoutMs: number) => Promise<IndexedAcousticRow[] | null>
>();
export function withPickerSeedFixtureForTest<T>(fixture: SeedFixture, fn: () => T): T {
  return seedFixtureScope.run(fixture, fn);
}
export function withPickerAcousticReaderForTest<T>(
  reader: (ids: readonly string[], timeoutMs: number) => Promise<IndexedAcousticRow[] | null>,
  fn: () => T,
): T {
  return acousticReaderFixture.run(reader, fn);
}

export interface PickerScope {
  // Listener requests with classified lyrical meaning. This is never set on
  // autonomous picks. Required meaning must not degrade into genre proxies;
  // supporting meaning may coexist with acoustic or mood selection.
  lyricTheme?: { topic: string; mode: 'required' | 'supporting'; candidates: LyricThemeCandidate[] } | null;
  // Controller-prepared, ranked strict-playlist slate. Only this slate may
  // supply selection IDs during this run; no optional discovery bypass.
  continuitySlate?: readonly any[];
  // Set only by the autonomous track picker; requests remain isolated.
  essentiaDiscovery?: boolean;
  // Private autonomous show snapshot; not a new eligibility rule.
  captionShow?: { id: string; playlistIds: readonly string[]; playlistStrict: boolean; rawIds: ReadonlySet<string> };
  // Bounded soft musical trajectory on already eligible discovery candidates.
  directionEnergy?: EnergyDirection | null;
  trajectoryActive?: boolean;
  trajectoryShowId?: string | null;
  trajectoryMovementStartedAt?: string | null;
  // V2.5.1 private factual history, independent of strict scoring eligibility.
  verifiedHistory?: VerifiedAirplayContext | null;
  autonomousMovementIntent?: 'build' | 'release' | 'hold' | 'contrast' | null;
  // Set exclusively by the autonomous picker after validating its predecessor.
  selection?: { predecessorId: string; recentAiredIds: string[] };
  // Private opt-in audit observer; receives bounded counters only.
  selectionAudit?: (observation: PickerSelectionObservation) => void;
  essentiaAudit?: {
    setEssentiaAvailability(available: boolean): void;
    captureProfileExposure(ids: Iterable<string | null | undefined>): void;
    noteTraitInvocation(): void;
    captureTraitResult(ids: Iterable<string | null | undefined>, status: PickerEssentiaAudit['trait_result']): void;
    noteV2Joint?(unavailable: boolean): void;
    noteV2Compare?(): void;
    captureV2Comparison?(observation: PickerComparisonObservation): void;
    captureV2Profiles?(ids: Iterable<string | null | undefined>): void;
    captureV2JointCandidates?(ids: Iterable<string | null | undefined>): void;
  };
  // Optional attempt-local accumulator. The track picker supplies this so it
  // can snapshot the same IDs exposed through PickerExtras even if the agent
  // rejects/throws before returning extras. Not prompt/tool data.
  seen?: Map<string, any>;
  // Resolved once through the cached OpenSubsonic extension probe. False on
  // requests and unsupported servers, so no discovery pass hits a dead tool.
  sonicSimilarity: boolean;
  episodeSource: ArtistEpisodeSource | null;
  recentIds: Set<string>;
  // lowercased "title|artist" — backfilled entries lack ids
  recentKeys: Set<string>;
  // Count-based HARD no-repeat set (last N distinct plays), non-relaxable: a
  // track here survives the starvation cascade, so the agent cannot re-pick a
  // just-played song. From show-recency.hardRecentFor: the last N distinct
  // plays, or a full rotation's own airings (#1919); empty on the request path
  // (requests exempt).
  hardRecentIds: Set<string>;
  // lowercased "title|artist" — blocks id-less backfilled plays
  hardRecentKeys: Set<string>;
  // The five show locks below apply only for a strict show (one filtersStrict
  // toggle governs all of them), are any-of lists, and are HARD in collect() —
  // no per-tool never-starve. null/empty = no lock. None is set on the request
  // path: an explicit listener ask wins.
  genreLock: string[] | null;
  // Unknown-year tracks drop (#929).
  eraLock: { fromYear?: number | null; toYear?: number | null }[] | null;
  moodLock: string[] | null;
  // Analysed bands; unknowns drop.
  energyLock: string[] | null;
  vocalLock: VocalMode | null;
  // Minimum track length in seconds (#1573), show floor else station default,
  // resolved by settings.effectiveMinTrackSec. NOT gated on filtersStrict — it
  // is the twin of the max-track-length cap, which no show opts into either.
  // HARD here; the pool picker never-starves on the same floor behind it.
  // null = no floor, and not set on the request path.
  minTrackSec: number | null;
  maxTrackSec: number | null;
  // A clean show: tracks tagged explicit drop from every tool's results (music/
  // explicit-policy.ts). NOT gated on filtersStrict, and the one show rule the
  // request path keeps, because a listener's ask must not air what the operator
  // ruled out. HARD here, like the excluded playlists.
  excludeExplicit: boolean;
  // Union of a strict playlist-anchored show's pinned Navidrome playlists; every
  // tool's candidates are intersected with it, HARD with no never-starve to
  // off-playlist, because a playlist is an exact set and showPlaylistTracks is
  // the guaranteed in-set source. null = no lock; not set on the request path.
  playlistLock: Set<string> | null;
  // The show's playlist union tracks; registers the showPlaylistTracks tool. Set
  // in BOTH strict (with playlistLock) and soft (prompt preference only) modes.
  playlistTracks: any[] | null;
  // A strict-filter show's whole eligible catalogue (music/show-recency.ts
  // strictShowLibraryPool), before recency. Registers showPoolTracks when it is
  // small enough to hand over whole. null when the show is not strict, or when
  // a strict playlist or a prepared episode already names the source; not set
  // on the request path.
  showPool: any[] | null;
  // Configured pins, including an unresolved playlist anchor.
  hasPlaylistAnchor: boolean;
  hasPinnedMoods: boolean;
  // Ids from the show's excluded playlists, dropped from every tool's results so
  // the agent never sees a blocklisted track. null = no exclusions.
  excludedIds: Set<string> | null;
  // Tracks listeners liked recently (likes.djFavourites — the likes.influenceDj
  // opt-in, windowed and capped by likes.windowDays/maxTracks); registers the
  // listenerFavourites tool. A preference source, never a lock: the tracks still
  // pass every lock and recency guard in collect(). null on the request path,
  // where the listener's own ask is the only steer.
  listenerFavourites: Array<{ track: any; count: number }> | null;
  // The active sonic journey's waypoint vector. When present the
  // tracksTowardJourney tool is registered closing over it, so the agent sees
  // only the tracks near it.
  audioWaypoint: JourneyWaypoint | null;
  // Request path only: registers identifyRequestedTrack. No-op unless a
  // web-search provider is ready. Never set on the per-track picker.
  resolveReferences: boolean;
  // Request-only evidence budget shared by every identifyRequestedTrack tool
  // invocation in one agent run. This prevents a model retry from exceeding
  // the three-search provider budget.
  evidenceSearch?: { limit: number; used: number; seen: Set<string> };
  // Request path only: the listener's cleaned words. searchLibrary looks the
  // recording they name up itself (#2195), so a named track never hangs on how
  // the model worded its query. Data: it picks library rows and reaches no
  // prompt or tool answer. null on every pick path.
  requestText: string | null;
}

// Every field defaults to "no constraint". Spread over a partial so there is
// exactly one place a new field's default lives.
const NO_SCOPE: PickerScope = {
  sonicSimilarity: false,
  episodeSource: null,
  lyricTheme: null,
  recentIds: new Set(),
  recentKeys: new Set(),
  hardRecentIds: new Set(),
  hardRecentKeys: new Set(),
  genreLock: null,
  eraLock: null,
  moodLock: null,
  energyLock: null,
  vocalLock: null,
  minTrackSec: null,
  maxTrackSec: null,
  excludeExplicit: false,
  playlistLock: null,
  playlistTracks: null,
  showPool: null,
  hasPlaylistAnchor: false,
  hasPinnedMoods: false,
  excludedIds: null,
  listenerFavourites: null,
  audioWaypoint: null,
  resolveReferences: false,
  evidenceSearch: undefined,
  requestText: null,
};

export function pickerScope(partial: Partial<PickerScope> = {}): PickerScope {
  return { ...NO_SCOPE, ...partial };
}

// What each tool module is handed: the scope plus the shared machinery — the
// `seen` accumulator, the filter/slim/record pipeline, the empty-result note
// builder, and the index-coverage flags the conditional tools gate on.
type CollectOptions = {
  maxPerArtist?: number;
  preserveRank?: boolean;
  directionRanking?: boolean;
  trajectoryExpansion?: boolean;
  order?: 'source';
  preferredEnergy?: string;
  similarity?: { kind: 'audio' | 'text'; reference: string };
};

export interface PickerContext {
  scope: PickerScope;
  essentia: EssentiaReader | null;
  // id → slim song across all tool calls; the picker resolves the agent's final
  // id choice against this.
  seen: Map<string, any>;
  // Typed dependency failures observed by tools. The request path uses this
  // to distinguish an evidence miss from a configured provider outage.
  failures: unknown[];
  evidenceSearch: { limit: number; used: number; seen: Set<string> };
  collect(list: any, cap?: number, opts?: CollectOptions): any[];
  collectAsync(list: any, cap?: number, opts?: CollectOptions): Promise<any[]>;
  // Widen source fetches under strict show locks, before collect's hard filter.
  candidateLimit(limit: number): number;
  eligibleEvidenceIds(deadlineMs: number): Promise<{ status: 'complete'; ids: string[] } | { status: 'incomplete' }>;
  reserveMusicEvidence(maxBytes: number): { bytes: number; release(usedBytes: number): void } | null;
  emptyResult(matched: number, hint: string): { tracks: any[]; note: string; rule: string };
  seedSimilarity(songId: string, primary: 'audio' | 'text'): Promise<{ tracks: any[]; matched: number; fellBack: boolean }>;
  seedSimilarityAsync(songId: string, primary: 'audio' | 'text'): Promise<{ tracks: any[]; matched: number; fellBack: boolean }>;
  // Id-level union of the recency sets, pushed INTO KNN queries. The key-based
  // sets can't ride along (vec0 rows carry only ids); collect() catches those
  // post-hoc.
  knnExclude: Set<string>;
  stats: { total?: number; withEmbedding?: number; withAudioEmbedding?: number; [k: string]: any };
  hasTextEmbeddings: boolean;
  hasAudioEmbeddings: boolean;
  hasEmbeddingProvider: boolean;
  // True when most of the text index is label-only vectors, i.e. "semantic
  // similarity" is really artist-string proximity. The text-similarity tools
  // adjust their descriptions accordingly.
  textIndexDegraded: boolean;
}

export function buildPickerContext(
  scope: PickerScope,
  readAcoustics = acousticReaderFixture.getStore(),
  seedFixture: SeedFixture | undefined = seedFixtureScope.getStore(),
): PickerContext {
  const {
    recentIds, recentKeys, hardRecentIds, hardRecentKeys,
    genreLock, eraLock, moodLock, energyLock, vocalLock,
    minTrackSec, maxTrackSec, excludeExplicit, playlistLock, excludedIds,
  } = scope;

  const seen = scope.seen ?? new Map<string, any>();
  const failures: unknown[] = [];
  const evidenceSearch = scope.evidenceSearch || { limit: 3, used: 0, seen: new Set<string>() };
  // Read from `seen` itself, not counted in collect(): a caller may merge
  // another registry's candidates into this map (dj-agent's genre steer).
  const holdsFresh = () => {
    for (const [id, song] of seen) {
      if (!recentIds.has(id) && !(song?.title && recentKeys.has(trackKey(song)))) return true;
    }
    return false;
  };

  // #1655: only ~7% of the reported library passed instrumental + low energy.
  // A bounded 5x fetch gives the hard filters more neighbours to work with,
  // without increasing the model's cap or adding retries.
  // Unlocked runs, and request runs outside a clean show, retain their historical
  // source sizes.
  const hasDiscoveryLock = !!(genreLock?.length || eraLock?.length || moodLock?.length || energyLock?.length || vocalLock || excludeExplicit || playlistLock);
  const candidateLimit = (limit: number) => hasDiscoveryLock ? limit * 5 : limit;
  const essentia = scope.essentiaDiscovery ? getEssentiaReader() : null;
  // The legacy evidence ledger is deliberately preserved for flag-off parity.
  // v2.2 bypasses it at callers; no economic token budget is enforced there.
  const maximalV3 = trajectoryEnabled() && process.env.SUBWAVE_MI_DIRECTOR_V3 === '1';
  const uncappedDiscovery = scope.essentiaDiscovery === true
    && (maximalV3 || (process.env.SUBWAVE_MUSIC_EVIDENCE_V2 === '1'
      && process.env.SUBWAVE_MUSIC_CONTEXT_UNCAPPED === '1'));
  let remainingEvidenceBytes = 32 * 1024;
  const reserveMusicEvidence: PickerContext['reserveMusicEvidence'] = maxBytes => {
    if (!Number.isInteger(maxBytes) || maxBytes <= 0 || remainingEvidenceBytes <= 0) return null;
    const bytes = Math.min(maxBytes, remainingEvidenceBytes);
    remainingEvidenceBytes -= bytes;
    let released = false;
    return { bytes, release(usedBytes) {
      if (released) return;
      released = true;
      const used = Number.isFinite(usedBytes) ? Math.max(0, Math.min(bytes, Math.ceil(usedBytes))) : bytes;
      remainingEvidenceBytes += bytes - used;
    } };
  };
  scope.essentiaAudit?.setEssentiaAvailability(essentia !== null);

  // Pushed into every KNN query so a heavily-aired cluster answers with its next
  // neighbours out instead of thinning toward empty.
  const knnExclude: Set<string> = new Set([...recentIds, ...hardRecentIds]);

  const restrict = (list: any[]) => restrictPickerCatalogue(list, scope);
  const eligibleEvidenceIds: PickerContext['eligibleEvidenceIds'] = async deadlineMs => {
    if (!scope.essentiaDiscovery) return { status: 'incomplete' };
    const result=await readPickerEvidenceCohort(scope,()=>new Set(seen.keys()),deadlineMs,false);
    return result.status==='complete' ? {status:'complete',ids:result.eligible.map(t=>t.id)} : result;
  };

  // Filter recents, slim, and record into `seen` so the picker can resolve the
  // agent's final id choice to a full track. Drops recently-played tracks (by
  // id/key) and tracks already surfaced this pick; artists are NOT filtered (see
  // the buildPickerTools note in index.ts). cap=8 keeps per-tool input tokens
  // down; `seen` still accumulates across the whole loop.
  //
  // `maxPerArtist` (default 3) is a CAP, deliberately not an artist-recency strip
  // (#618 — a strip gutted the similarity tools to ~1 survivor on niche
  // catalogues): one artist just can't fill all 8 slots, which is what a
  // label-only embedding index does on a keyless install. The two single-artist
  // tools (topSongsByArtist, recentByArtist) opt out. A strict PLAYLIST show opts
  // out wholesale — playlistLock has already intersected the pool with the
  // operator's pinned set, and a single-artist playlist is the point of pinning.
  const collect = (list: any, cap = uncappedDiscovery ? 12 : 8, opts: CollectOptions = {}) => {
    // Strict show: filter BEFORE recency + cap, so the 8 the agent sees are
    // genre-/era-/mood-/energy-pure. Each lock is HARD (starve:true) — a tool
    // with no match contributes nothing and emptyResult steers the model
    // elsewhere. Dead-air is guarded at wider scopes: a run with zero candidates
    // falls to the pool picker, and behind that the auto.m3u coast. The locks are
    // pre-resolved and coverage-gated in pickViaSelectionRoute, so an un-analysed library
    // can't starve every tool for the whole show.
    //
    // Ordering is a freshness-biased shuffle (music/airing.ts): a KNN tool's
    // top-60 must not reach the model in similarity order, or the cap of 8 pins
    // the same neighbours every pick. Randomness stays dominant; with no play
    // history this is a plain shuffle. recentByArtist keeps source order so
    // its newest eligible releases survive the cap; a rank-preserving caller
    // (preserveRank) keeps its own order too.
    const source: any[] = Array.isArray(list) ? list : [];
    let pool = restrict(opts.order === 'source' || opts.preserveRank
      ? source
      : freshnessBiasedOrder(source, library.lastAiredInfo(), Date.now()));
    // Minimum track length (#1573): hard, and BEFORE the playlist lock, so a
    // pinned playlist's own 40-second interlude drops too — the floor is about
    // what the station will AIR, not which source a track came from.
    // Blocklisted playlists drop AFTER the playlist lock, so exclusion overrides
    // the anchor. No never-starve: a show that excludes its whole pool leaves
    // `seen` empty and the LLM pick is skipped, with the auto.m3u coast behind it.
    // A mood's energy request is a preference: matches first, then the same
    // mood fills remaining slots. Explicit locks above still exclude bands.
    // One collector preserves the per-artist cap across both groups.
    if (opts.preferredEnergy) {
      const matches = (s: any) => (s.energy ?? library.get(s.id)?.energy) === opts.preferredEnergy;
      pool = [...pool.filter(matches), ...pool.filter(s => !matches(s))];
    }
    const accepted = filterPickerCandidates(pool, {
      recentIds,
      recentKeys,
      hardRecentIds,
      hardRecentKeys,
      seenIds: new Set(seen.keys()),
      // Relax track recency for the list, not per source (#2320): once `seen`
      // holds a fresh candidate, a source left with only just-played tracks
      // contributes nothing rather than letting them in beside it.
      allowTrackRelaxation: !holdsFresh(),
      maxPerArtist: scope.episodeSource ? Infinity : opts.maxPerArtist ?? (playlistLock ? Infinity : 3),
      cap,
    });
    const out: any[] = [];
    for (const s of accepted) {
      out.push(slimTagged(s, opts));
    }
    return out;
  };

  const slimTagged = (s: any, opts: CollectOptions) => {
    const score = s._similarity;
    const similarity = opts.similarity && typeof score === 'number' && Number.isFinite(score)
      && score >= -1 && score <= 1
      ? { ...opts.similarity, score: Math.round(score * 10000) / 10000 } : null;
    const slimmed = slim({ ...s, ...(similarity ? { similarity } : {}) });
    seen.set(s.id, slimmed);
    return slimmed;
  };
  const attempt = scope.selection ? createSelectionAttempt() : null;
  let trajectoryCohortUsed = false; // at most one indexed eligible-cohort probe per Agent pick
  const collectSelection: PickerContext['collectAsync'] = (list, cap = uncappedDiscovery ? 12 : 8, opts = {}) => {
    const emit = (s: any) => slimTagged(s, opts);
    if (!attempt || !scope.selection) {
      const accepted = collect(list, cap, opts);
      scope.selectionAudit?.({
        reason: 'no_eligible_context', eligibleCandidates: Array.isArray(list) ? list.length : 0,
        offeredCandidates: accepted.length,
      });
      return Promise.resolve(accepted);
    }
    const selection = scope.selection;
    return attempt.transaction(async () => {
      // Exactly one shuffle: the very same pool supplies both ranked and
      // fail-open results. Restrictions precede scoring and caps.
      const source: any[] = Array.isArray(list) ? list : [];
      let pool = restrict(opts.order === 'source' || opts.preserveRank
        ? source
        : freshnessBiasedOrder(source, library.cachedLastAiredInfo(), Date.now()));
      if (opts.preferredEnergy) {
        const matches = (s: any) => (s.energy ?? library.get(s.id)?.energy) === opts.preferredEnergy;
        pool = [...pool.filter(matches), ...pool.filter(s => !matches(s))];
      }
      const maxPerArtist = scope.episodeSource ? Infinity : opts.maxPerArtist ?? (playlistLock ? Infinity : 3);
      const eligible = filterPickerCandidates(pool, {
        recentIds, recentKeys, hardRecentIds, hardRecentKeys,
        seenIds: new Set(seen.keys()), maxPerArtist: Infinity, cap: Infinity,
      });
      // The three broad discovery tools may ask the existing joint index to
      // examine up to 64 eligible members of THEIR source pool, before the
      // usual 12-result cap. Hard show/playlist/recent rules already applied.
      // This is a bounded source-cohort probe, not a global catalog sweep.
      let jointScores: Map<string, number> | null = null;
      if (trajectoryEnabled() && scope.trajectoryActive && opts.trajectoryExpansion && !trajectoryCohortUsed
          && scope.directionEnergy && essentia?.searchJoint && eligible.length >= 14) {
        trajectoryCohortUsed = true;
        const sample = eligible.slice(0, 64).map(s => s.id).filter((id): id is string => typeof id === 'string');
        if (new Set(sample).size === sample.length) {
          try {
            // Arousal follows the movement's explicit energy intent. If the
            // verified predecessor has complete valence evidence, optionally
            // use its broad polarity as a *low-weight* palette-continuity hint.
            // No text destination is parsed into fabricated numerical targets.
            const previous = cachedPredecessor(scope.selection?.predecessorId,
              scope.trajectoryShowId ?? null, scope.trajectoryMovementStartedAt);
            const preferences = [
              { family: 'arousal' as const, key: 'value',
                direction: scope.directionEnergy === 'build' ? 'high' as const : 'low' as const, weight: 1 },
              ...(previous?.valence === null || previous?.valence === undefined ? [] : [{
                family: 'valence' as const, key: 'value',
                direction: previous.valence >= 0.5 ? 'high' as const : 'low' as const,
                weight: 0.25,
              }]),
            ];
            const result = await searchEligibleCohort(sample, preferences,
              essentia.searchJoint, performance.now() + 1400);
            if (result.status === 'complete' && result.results.length >= 2) {
              jointScores = new Map(result.results.filter(r => r.tier === 'full')
                .map(r => [r.id, r.score] as const));
            }
            logEvent('direction.trajectory_cohort', {
              status: result.status, reason: result.status === 'incomplete' ? result.reason : null,
              eligible: eligible.length, sampled: sample.length,
              verified: result.status === 'complete' ? result.results.length : 0,
            });
          } catch { /* failed optional evidence changes nothing */ }
        }
      }
      const baseline = () => filterPickerCandidates(eligible, { maxPerArtist, cap });
      let accepted = baseline();
      let reason: PickerSelectionObservation['reason'] = 'no_eligible_context';
      let lookupMs: number | undefined;
      if (eligible.length > 256) {
        reason = 'candidate_ceiling';
      } else if (eligible.length) {
        let acousticIndex: ReturnType<typeof getSharedAcousticIndex> = null;
        try { if (!readAcoustics) acousticIndex = getSharedAcousticIndex(); } catch {}
        if (!readAcoustics && !acousticIndex) {
          reason = 'index_unavailable';
        } else {
          const lookup = await attempt.lookupObserved(
          eligible.map(s => s.id), [selection.predecessorId, ...selection.recentAiredIds],
          async (ids, timeout) => {
            if (readAcoustics) return readAcoustics(ids, timeout);
            return acousticIndex ? acousticIndex.lookup(ids, timeout) : null;
          },
        );
          lookupMs = lookup.elapsedMs;
          reason = lookup.reason === 'candidate_ceiling' ? 'candidate_ceiling'
            : lookup.reason === 'deadline_or_budget' ? 'deadline_or_budget'
              : lookup.reason === 'no_eligible_context' ? 'no_eligible_context'
                : lookup.reason === 'index_unavailable' ? 'index_unavailable'
                  : 'missing_predecessor_evidence';
          try { if (lookup.rows) {
          const rows = lookup.rows;
          const byId = new Map(rows.map(row => [row.id, row]));
          const evidence = (row: IndexedAcousticRow | undefined): AcousticEvidence | null => {
            if (!row?.track) return null;
            const track = row.track;
            const ranges = track.key_ranges_json ? parseKeyRanges(track.key_ranges_json) : null;
            return { bpm: track.bpm, key: track.musical_key,
              keyStart: openingKeyFrom(ranges, track.musical_key),
              keyEnd: endingKeyFrom(ranges, track.duration_sec == null ? null : track.duration_sec * 1000, track.musical_key),
              pace: track.pace_json ? parsePaceSpans(track.pace_json) : null, vector: row.vector };
          };
          const predecessor = evidence(byId.get(selection.predecessorId));
          if (predecessor) {
            const aired = selection.recentAiredIds.map(id => evidence(byId.get(id))).filter((x): x is AcousticEvidence => x !== null);
            const playlistIds = new Set((scope.playlistTracks ?? []).map(s => s.id));
            const ranked = eligible.map((s, i) => {
              const acoustic = evidence(byId.get(s.id));
              const score = scoreSelection({ enabled: true, sameShow: true, anchorReliable: true, predecessor,
                recentAired: aired, candidate: acoustic ?? {}, baselineRank: i, candidateCount: eligible.length,
                softBoundPlaylistMember: !playlistLock && playlistIds.has(s.id),
                ...(trajectoryEnabled() ? { coverageAware: true,
                  movementIntent: scope.autonomousMovementIntent ?? null } : {}),
              });
              const joint = jointScores?.get(s.id);
              const utility = joint === undefined ? score.utility
                : score.utility * 0.90 + joint * 0.10;
              return { value: s, id: s.id, artistKey: artistKey(s), baselineIndex: i, utility, acoustic, flow: score.flow };
            });
            // Missing evidence must not turn MMR into a different baseline.
            if (ranked.some(item => item.flow !== null) || (jointScores?.size ?? 0) >= 2) {
              accepted = composeSelection(ranked, cap, maxPerArtist);
              const baselineIds = baseline().map(s => s.id);
              const acceptedIds = accepted.map(s => s.id);
              const baselineSet = new Set(baselineIds);
              const membershipChanged = baselineSet.size !== new Set(acceptedIds).size
                || acceptedIds.some(id => !baselineSet.has(id));
              reason = membershipChanged ? 'scored_membership_change' : 'scored_no_membership_change';
              scope.selectionAudit?.({
                reason, eligibleCandidates: eligible.length, offeredCandidates: accepted.length,
                lookupMs, orderedShortlistChanged: baselineIds.length !== acceptedIds.length
                  || baselineIds.some((id, i) => acceptedIds[i] !== id),
              });
              return accepted.map(emit);
            }
            reason = 'missing_flow';
          }
          }
          } catch {
          // Malformed optional evidence must not lose an otherwise valid tool.
            reason = 'scorer_exception';
          }
        }
      }
      // No predecessor acoustic index? The verified joint cohort can still
      // provide a small, soft membership improvement. Missing data remains
      // neutral and the same MMR artist limits continue to apply.
      if (jointScores && jointScores.size >= 2) {
        // Large source lists can contain thousands of tracks. Never defeat
        // the existing 256-ID ceiling by composing the whole catalogue: keep
        // the normal shortlist and at most 12 verified, in-source alternatives.
        const selected = new Map<string, any>(accepted.map(s => [s.id, s]));
        for (const s of eligible) {
          if (selected.size >= cap + 12) break;
          if (jointScores.has(s.id) && !selected.has(s.id)) selected.set(s.id, s);
        }
        const shortlist = [...selected.values()];
        const n = shortlist.length;
        const ranked = shortlist.map((s, i) => ({ value: s, id: s.id,
          artistKey: artistKey(s), baselineIndex: i, acoustic: null,
          utility: 0.9 * (n === 1 ? 1 : (n - 1 - i) / (n - 1))
            + 0.1 * (jointScores.get(s.id) ?? (n === 1 ? 1 : (n - 1 - i) / (n - 1))) }));
        const beforeIds = accepted.map(s => s.id);
        accepted = composeSelection(ranked, cap, maxPerArtist);
        const afterIds = accepted.map(s => s.id);
        const beforeSet = new Set(beforeIds);
        reason = beforeSet.size !== new Set(afterIds).size || afterIds.some(id => !beforeSet.has(id))
          ? 'scored_membership_change' : 'scored_no_membership_change';
      }
      scope.selectionAudit?.({
        reason, eligibleCandidates: eligible.length, offeredCandidates: accepted.length, lookupMs,
      });
      return accepted.map(emit);
    });
  };
  // One predecessor evidence read per pick, never one per song/tool call.
  // selectionContext proves the intended next pair, but a held-tail track has
  // NOT aired: the model-facing comparison must remain explicitly provisional.
  let predecessorEvidence: Promise<any | null> | null = null;
  const getPredecessorEvidence = () => {
    if (!predecessorEvidence) predecessorEvidence = (async () => {
      if (!scope.selection?.predecessorId || !essentia) return null;
      const found = await readVerifiedModelProfiles([scope.selection.predecessorId], essentia);
      return found.profiles.get(scope.selection.predecessorId) ?? null;
    })();
    return predecessorEvidence;
  };
  const attachV2 = async (tracks: any[]): Promise<any[]> => {
    let enriched = tracks;
    const uncapped = uncappedDiscovery;
    if (scope.essentiaDiscovery && (maximalV3 || process.env.SUBWAVE_MUSIC_EVIDENCE_V2 === '1')
        && essentia?.lookupV2 && enriched.length > 0 && enriched.length <= 12
        && (uncapped || remainingEvidenceBytes > 0)) {
      if (uncapped) {
        // Keep the existing 12-ID physical socket boundary; do not divide
        // verified profiles into arbitrary per-song/token shares.
        try {
          const ids = enriched.map(track => track?.id);
          if (ids.every(id => typeof id === 'string' && id) && new Set(ids).size === ids.length) {
            const found = maximalV3
              ? await readVerifiedModelProfiles(ids, essentia)
              : null;
            const lookup = found ? null : await lookupV2WithStatus(essentia, ids);
            const rows = found?.profiles ?? (lookup?.status === 'ok' ? lookup.rows : null);
            if (rows?.size) {
              enriched = maximalV3 ? attachMaximalMusicEvidence(enriched, rows)
                : attachCompleteMusicEvidence(enriched, rows);
              if (maximalV3 && scope.selection?.predecessorId && rows.size >= 2) {
                const predecessor = await getPredecessorEvidence();
                enriched = enriched.map(track => {
                  const candidate = rows.get(track?.id);
                  return predecessor && candidate ? { ...track, predecessor_comparison: {
                    ...compareMusicalEvidence(predecessor, candidate,
                      { sameShow: true, predecessorReliable: true, request: false }),
                    provenance: 'intended_next_pair_not_verified_airplay',
                  } } : track;
                });
              }
              if (found?.status === 'partial') enriched = enriched.map(track =>
                rows.has(track?.id) ? track : { ...track, musical_evidence_status: 'unavailable' });
            } else enriched = enriched.map(track => ({ ...track,
              musical_evidence_status: lookup?.status === 'transport_limit'
                ? 'transport_limit_use_compare' : 'lookup_unavailable',
            }));
          }
        } catch {
          enriched = enriched.map(track => ({ ...track, musical_evidence_status: 'lookup_unavailable' }));
        }
      } else {
        // Legacy v2/v2.1 path: byte-for-byte stable when v2.2 is off.
        const reserved = Math.min(8192, remainingEvidenceBytes);
        remainingEvidenceBytes -= reserved;
        let used = 0;
        try {
          const ids = enriched.map(track => track?.id);
          if (ids.every(id => typeof id === 'string' && id) && new Set(ids).size === ids.length) {
            const rows = await essentia.lookupV2(ids);
            if (rows) {
              const attached = attachCompactMusicEvidence(enriched, rows, reserved, {
                allowBriefFallback: process.env.SUBWAVE_MUSIC_CONTEXT_V21 === '1',
              });
              enriched = attached.tracks;
              used = attached.bytes;
            }
          }
        } catch { /* optional evidence must not affect candidate admission */ }
        finally { remainingEvidenceBytes += reserved - used; }
      }
    }
    return enriched;
  };
  const collectAsync: PickerContext['collectAsync'] = async (list, cap = uncappedDiscovery ? 12 : 8, opts = {}) => {
    const enriched = await attachV2(await enrichEssentia(essentia, await collectSelection(list, cap, opts)));
    const predecessorPoint = trajectoryEnabled() && scope.trajectoryActive
      ? cachedPredecessor(scope.selection?.predecessorId,
        scope.trajectoryShowId ?? null, scope.trajectoryMovementStartedAt) : null;
    const result = predecessorPoint && scope.essentiaDiscovery && opts.directionRanking !== false
      ? trajectoryRankCandidates(enriched, predecessorPoint, scope.directionEnergy ?? null, true,
          scope.autonomousMovementIntent === 'contrast' ? 'contrast' : null)
      : process.env.SUBWAVE_MUSIC_DIRECTION_V1 === '1' && scope.essentiaDiscovery
        && opts.directionRanking !== false
        ? orderByArousalDirection(enriched, scope.directionEnergy ?? null) : enriched;
    if (scope.essentiaDiscovery && (maximalV3 || process.env.SUBWAVE_MUSIC_EVIDENCE_V2 === '1')) {
      scope.essentiaAudit?.captureV2Profiles?.(enriched.filter(track => track?.musical_evidence).map(track => track?.id));
    }
    scope.essentiaAudit?.captureProfileExposure(
      enriched.filter(track => track?.audio_profile).map(track => track?.id),
    );
    return result;
  };

  // On an empty tool result, say WHY and what to try next: a bare [] draws a
  // fabricated id. `matched` is the pre-recency-filter count, so the note can
  // distinguish "nothing matches" from "matches exist but were all filtered" —
  // opposite next moves. A strict lock is anything that can drop a candidate the
  // source DID return, so all of them count here, not just recency.
  const hasStrictLock = !!(genreLock?.length || eraLock?.length || moodLock?.length || energyLock?.length || vocalLock || playlistLock || excludedIds || minTrackSec || maxTrackSec || excludeExplicit);
  // The seed clause rides here as well as on the schema field (#1247): this is
  // the message in context at the moment the model fails, and "never invent a
  // song id" is satisfied by echoing the on-air seed. Wording from
  // util/pick-seed.ts.
  const emptyResult = (matched: number, hint: string) => ({
    tracks: [] as any[],
    note: matched > 0
      ? `${matched} matching track(s) exist but were all played recently, already shown this pick${hasStrictLock ? ', or outside this show\'s strict filters' : ''} — ${hint}`
      : hint,
    rule: `Never invent a song id — only ids returned by a tool are valid picks. ${SEED_NOT_A_PICK_CLAUSE}`,
  });

  // Index counts snapshotted once at tool-build time; pickViaSelectionRoute awaits
  // library.load() first, so stats() never returns its empty-sentinel zeros
  // here. Tools whose backing index is empty are conditionally registered —
  // offering a dead tool spends the discovery call on a guaranteed-empty result.
  // pickStats(), not the dashboard's stats(): this runs on every pick (#1723).
  const stats = library.pickStats();
  const hasTextEmbeddings = seedFixture?.text ?? (stats.withEmbedding ?? 0) > 0;
  const hasAudioEmbeddings = seedFixture?.audio ?? (stats.withAudioEmbedding ?? 0) > 0;
  const hasEmbeddingProvider = embeddings.isAvailable();
  // Same 50% threshold the coverage UI calls similarityThin.
  const labelShare = library.labelOnlyShare();
  const textIndexDegraded = labelShare != null && labelShare > 0.5;

  // Seed-similarity with a cross-index rescue (#1247). An empty seed tool corners
  // a forced-tool provider — it gets one discovery call, and the only well-formed
  // id left in context is the on-air seed. Index registration keys on whether an
  // index holds ANY vectors, never on whether it covers THIS seed, and coverage
  // is routinely partial, so answer from the other index and say so.
  //
  // Gated on the primary returning NOTHING AT ALL (no vector for the seed). A
  // primary that matched but was filtered by recency keeps emptyResult, whose
  // note steers correctly and describes a different situation.
  type SeedGather = (list: any[], kind: 'audio' | 'text', reference: string) => any[] | Promise<any[]>;
  const seedFlow = async (songId: string, primary: 'audio' | 'text', gather: SeedGather) => {
    const K = candidateLimit(60);
    const seed = library.get(songId);
    const reference = seed?.title
      ? `seed track: “${seed.title}”${seed.artist ? ` by ${seed.artist}` : ''}` : 'discovery seed';
    const audioFirst = primary === 'audio';
    const lookup = (which: 'audio' | 'text') =>
      seedFixture ? seedFixture.lookup(songId, which) : which === 'audio'
        ? library.tracksLikeThisAudioAsync(songId, K, { excludeIds: knnExclude })
        : library.tracksLikeThisAsync(songId, K, { excludeIds: knnExclude });
    const list = await lookup(primary);
    if (list.length) return { tracks: await gather(list, primary, reference), matched: list.length, fellBack: false };
    const other = audioFirst ? 'text' : 'audio';
    const otherIndexed = audioFirst ? hasTextEmbeddings : hasAudioEmbeddings;
    if (otherIndexed) {
      const alt = await lookup(other);
      if (alt.length) {
        const rescued = await gather(alt, other, reference);
        // Only report the rescue if something SURVIVED the recency/lock filters.
        // A raw alt count with empty tracks would render emptyResult's matched>0
        // note about an index the model never asked, glued to a "no embedding
        // yet" hint about the one it did. Falling through to 0 keeps it coherent.
        if (rescued.length) return { tracks: rescued, matched: alt.length, fellBack: true };
      }
    }
    return { tracks: [] as any[], matched: 0, fellBack: false };
  };

  const seedSimilarity: PickerContext['seedSimilarity'] = (songId, primary) => seedFlow(songId, primary,
    (list, kind, reference) => {
      const tracks = collect(list, 8, { similarity: { kind, reference } });
      if (!attempt) scope.selectionAudit?.({
        reason: 'no_eligible_context',
        eligibleCandidates: list.length,
        offeredCandidates: tracks.length,
      });
      return tracks;
    });
  const seedSimilarityAsync: PickerContext['seedSimilarityAsync'] = async (songId, primary) => {
    if (!attempt) {
      const result = await seedSimilarity(songId, primary);
      const tracks = await attachV2(await enrichEssentia(essentia, result.tracks));
      if (scope.essentiaDiscovery && (maximalV3 || process.env.SUBWAVE_MUSIC_EVIDENCE_V2 === '1')) {
        scope.essentiaAudit?.captureV2Profiles?.(tracks.filter(track => track?.musical_evidence).map(track => track?.id));
      }
      scope.essentiaAudit?.captureProfileExposure(
        tracks.filter(track => track?.audio_profile).map(track => track?.id),
      );
      return { ...result, tracks };
    }
    return seedFlow(songId, primary, (list, kind, reference) =>
      collectAsync(list, undefined, { similarity: { kind, reference } }));
  };

  return { scope, essentia, seen, failures, evidenceSearch, collect, collectAsync, candidateLimit, eligibleEvidenceIds, reserveMusicEvidence, emptyResult, seedSimilarity, seedSimilarityAsync, knnExclude, stats, hasTextEmbeddings, hasAudioEmbeddings, hasEmbeddingProvider, textIndexDegraded };
}
