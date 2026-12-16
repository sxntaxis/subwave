// MI v3: source-grounded editorial evidence. This is a READ-ONLY briefing,
// never a discovery/eligibility authority and never a speculative airplay feed.
import * as library from '../../music/library.js';
import * as blocklist from '../../music/blocklist.js';
import * as settings from '../../settings.js';
import { applyStrictLocks } from '../../music/show-filter.js';
import { resolveEraYear } from '../../music/era-year.js';
import { applyTrackFloor } from '../../music/track-floor.js';
import { resolvePlaylistMemberSets, resolveShowPlaylistPoolDetailed } from '../../music/show-playlist.js';
import { getEssentiaReader, readEssentiaCatalogueLandscape, type EssentiaCatalogueScopes, type EssentiaReader } from '../../music/essentia-evidence.js';
import { readVerifiedModelProfiles } from '../../music/music-evidence-reader.js';
import { maximalMusicEvidence } from '../../music/music-evidence-profile.js';
import { getDb, getDbNonce } from '../../music/library-db/handle.js';
import { readClap2Activation } from '../../music/clap2-active-binding.js';
import { readClap2CatalogueLandscape } from '../../music/clap2-catalogue-landscape.js';
import { moodVocabHash } from '../../music/audio-moods.js';
import { readDirectorClap2 } from '../../music/clap2-director-evidence.js';
import { summarizeDirectorCatalogue, uniqueLandscapeTracks, type AcousticCoverage } from '../../music/director-catalogue-landscape.js';
import type { VerifiedAirplayContext } from './verified-airplay-context.js';
import { resolveAutonomousCatalogueScope, type CatalogueRecencySource } from './catalogue-scope.js';
import { readPickerEvidenceCohort } from '../../llm/internal/tools/picker/catalogue-cohort.js';
import { trackKey } from '../../music/recency.js';

const MAX_HISTORY = 12;
const MAX_CATALOGUE = 12;

export function directorClap2Binding() {
  const db = getDb();
  return db ? readClap2Activation(db, getDbNonce()) : null;
}

/** The same verified acoustic evidence and trajectory status passed to the LLM. */
export function directorV3EvidenceForPrompt(
  evidence: {
    verifiedHistory: unknown[];
    candidatePalette: unknown[];
    coverage: unknown;
    meaning: string;
    clap2?: Awaited<ReturnType<typeof readDirectorClap2>>;
    catalogueLandscape?: Awaited<ReturnType<typeof buildCatalogueLandscape>>;
    catalogueClap2?: Awaited<ReturnType<typeof readClap2CatalogueLandscape>>;
    selectableLandscape?: Awaited<ReturnType<typeof buildDirectorSelectableLandscape>>;
    essentiaLandscape?: Awaited<ReturnType<typeof readEssentiaCatalogueLandscape>>;
  },
  acoustic: unknown,
) {
  return {
    verifiedRecent: evidence.verifiedHistory,
    cataloguePalette: evidence.candidatePalette,
    ...(evidence.catalogueLandscape ? { catalogueLandscape: evidence.catalogueLandscape } : {}),
    ...(evidence.selectableLandscape ? { selectableCatalogueLandscape: evidence.selectableLandscape } : {}),
    ...(evidence.catalogueClap2 ? { catalogueAcousticLandscape: evidence.catalogueClap2.summary } : {}),
    ...(evidence.essentiaLandscape ? { catalogueEssentiaLandscape: evidence.essentiaLandscape } : {}),
    evidenceCoverage: evidence.coverage,
    evidenceMeaning: evidence.meaning,
    ...(evidence.clap2 ? { clap2Temporal: evidence.clap2.evidence } : {}),
    acoustic: acoustic ?? {
      status: 'unavailable',
      note: 'No verified acoustic observation available; never infer completion.',
    },
  };
}

// Remote playlist resolution is useful context, never permission to delay a
// separate editorial decision indefinitely. Pending reads remain optional.
async function optionalRead<T>(request: Promise<T>, timeoutMs = 3500): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([request, new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    })]);
  } catch { return null; }
  finally { if (timer) clearTimeout(timer); }
}

const clean = (v: unknown, max = 100): string | undefined =>
  typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) || undefined : undefined;

/** Deterministic rotating coverage of an already filtered cohort. No first-N
 * bias, no track ID leaves this module, no claim of future queue admission. */
export function chooseDirectorCatalogueSample<T extends { id?: string; artist?: string | null;
  moods?: string[] | null; energy?: string | null; genres?: string[] | null }>(
  tracks: readonly T[], show: { moods?: string[]; energies?: string[]; genres?: string[] } | null,
  exclude: ReadonlySet<string>, epoch: number, cap = MAX_CATALOGUE,
): T[] {
  const hash = (s: string) => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  };
  const seed = Math.floor(epoch / (15 * 60_000));
  const wantedMoods = new Set((show?.moods ?? []).map(x => x.toLowerCase()));
  const wantedGenres = new Set((show?.genres ?? []).map(x => x.toLowerCase()));
  const wantedEnergy = new Set(show?.energies ?? []);
  const ranked = tracks.filter(t => !!t?.id && !exclude.has(t.id!)).map(t => ({
    track: t,
    preferred: Number(
      (t.moods ?? []).some(x => wantedMoods.has(String(x).toLowerCase()))
      || (t.genres ?? []).some(x => wantedGenres.has(String(x).toLowerCase()))
      || (t.energy != null && wantedEnergy.has(t.energy))
    ),
    shuffle: hash(`${seed}:${t.id}`),
  })).sort((a, b) => b.preferred - a.preferred || a.shuffle - b.shuffle ||
    (a.track.id ?? '').localeCompare(b.track.id ?? ''));
  const chosen: T[] = [];
  const artists = new Set<string>();
  for (const { track } of ranked) {
    const artist = clean(track.artist)?.toLowerCase();
    if (artist && artists.has(artist)) continue;
    chosen.push(track);
    if (artist) artists.add(artist);
    if (chosen.length >= cap) return chosen;
  }
  for (const { track } of ranked) {
    if (chosen.some(t => t.id === track.id)) continue;
    chosen.push(track);
    if (chosen.length >= cap) break;
  }
  return chosen;
}

function candidateFacts(t: any, index: number) {
  let rec: any = null;
  let rich: any = null;
  let mix: { bpm: number | null; key: string | null; keyStart?: string | null; keyEnd?: string | null } | null = null;
  try { rec = library.getPlaybackMeta(t.id); } catch {}
  try { rich = library.get(t.id); } catch {}
  try { mix = library.bpmKeyFor(t); } catch {}
  const vocalRanges = Array.isArray(t.vocalRanges) ? t.vocalRanges : rich?.vocalRanges;
  const instrumental = Array.isArray(vocalRanges) ? vocalRanges.length === 0 : null;
  return {
    catalogueRef: `C${index + 1}`,
    title: clean(t.title, 120), artist: clean(t.artist), album: clean(t.album),
    year: resolveEraYear(t.year ?? rec?.year, t.originalYear ?? rec?.originalYear,
      t.yearUntrusted ?? rec?.yearUntrusted ?? t.isCompilation ?? rec?.isCompilation) ?? undefined,
    genres: (Array.isArray(t.genres) ? t.genres : Array.isArray(rec?.genres) ? rec.genres : [])
      .slice(0, 12).map((x: any) => clean(typeof x === 'string' ? x : x?.name, 60)).filter(Boolean),
    moods: (Array.isArray(t.moods) ? t.moods : Array.isArray(rec?.moods) ? rec.moods : []).slice(0, 12).map((x: unknown) => clean(x, 50)).filter(Boolean),
    energy: t.energy ?? rec?.energy ?? undefined,
    bpm: mix?.bpm ?? rec?.bpm ?? undefined,
    key: mix?.key ?? rec?.musicalKey ?? undefined,
    keyStart: mix?.keyStart ?? undefined, keyEnd: mix?.keyEnd ?? undefined,
    pace: rich?.paceMean ?? rec?.paceMean ?? undefined,
    audioMoods: (Array.isArray(rich?.audioMoods) ? rich.audioMoods : []).slice(0, 12)
      .map((x: unknown) => clean(x, 60)).filter(Boolean),
    lastfmTags: (Array.isArray(rich?.lastfmTags) ? rich.lastfmTags : []).slice(0, 24)
      .map((x: unknown) => clean(x, 60)).filter(Boolean),
    sectionCount: rich ? library.sectionCount(rich) ?? undefined : undefined,
    introMs: rich?.introMs ?? undefined,
    loudnessLufs: rich?.loudnessLufs ?? undefined,
    peakDb: rich?.peakDb ?? undefined,
    durationSeconds: t.durationSec ?? t.duration ?? rec?.duration_sec ?? undefined,
    ...(instrumental !== null ? { instrumental } : {}),
  };
}

// Resolve the entire observed source union. The existing playlist resolver
// deduplicates rips and excludes archive entries; its cache is not a live
// transaction. No claim of exact queue eligibility is made here.
async function catalogueCohort(show: any, future = false) {
  const anchors: string[] = [...new Set<string>((show?.playlistIds ?? []).filter(Boolean))];
  const exclusions: string[] = [...new Set<string>((show?.excludedPlaylistIds ?? []).filter(Boolean))];
  const strictPlaylist = !!show?.playlistStrict && anchors.length > 0;
  const [anchorResult, excludedMembers] = await Promise.all([
    anchors.length ? optionalRead(resolveShowPlaylistPoolDetailed({...show,playlistIds:anchors})) : Promise.resolve(null),
    exclusions.length ? optionalRead(resolvePlaylistMemberSets(exclusions)) : Promise.resolve(new Map<string, Set<string>>()),
  ]);
  const pool=anchorResult?.pool;
  const playlistStatus = !anchors.length ? 'not_configured' :
    anchorResult?.resolved === anchors.length ? 'resolved' : 'partial_or_unavailable';
  const exclusionStatus = excludedMembers?.size === exclusions.length ? 'resolved' : 'partial_or_unavailable';
  // A failed strict source or incomplete exclusion read cannot be described as
  // an empty or complete repertoire. Don't widen into the library as a guess.
  if ((strictPlaylist && playlistStatus !== 'resolved') || exclusionStatus !== 'resolved') return null;
  let local: ReturnType<typeof library.candidateFilterTracks> = [];
  let mirrorAvailable = false;
  try { if (getDb()) { local = library.candidateFilterTracks(); mirrorAvailable = local.length > 0; } } catch {}
  if (!strictPlaylist && !mirrorAvailable) return null;
  const localById = new Map(local.map(t => [t.id,t]));
  const anchored = (pool?.tracks ?? []).filter(t => typeof t?.id === 'string' && t.id)
    .map(t => localById.get(t.id) ?? t);
  const all = uniqueLandscapeTracks<any>(strictPlaylist ? anchored : [...anchored, ...local]);
  const excluded = new Set<string>();
  for (const members of excludedMembers?.values() ?? []) for (const id of members) excluded.add(id);
  const afterExclusions = all.filter(t => !excluded.has(t.id));
  // Existing blocklist uses the CURRENT active show and seasonal context. It
  // cannot honestly certify a future show; that view is structural only.
  const unblocked = future ? afterExclusions : blocklist.rejectBlocked(afterExclusions);
  const constrained = show?.filtersStrict ? applyStrictLocks(unblocked, {
    genres: show.genres ?? [], eras: show.eras ?? [], moods: show.moods ?? [],
    energies: show.energies ?? [], vocals: show.vocals || '',
  }, { starve: true }) : unblocked;
  const floor = applyTrackFloor(constrained, settings.effectiveMinTrackSec(show), { starve: true });
  return { tracks: floor, counts: { source:all.length, afterExclusions:afterExclusions.length,
    afterCurrentBlocklist:future?null:unblocked.length, afterConfiguredStrictLocks:constrained.length, afterFloor:floor.length },
    origin:strictPlaylist?'playlist_union':anchors.length?'playlist_and_library_index':'library_index',
    playlistStatus, mirrorAvailable, future, anchorCount:anchored.length, unmirroredAnchors:anchored.filter(t=>!localById.has(t.id)).length };
}

function catalogueClap2Coverage(): AcousticCoverage | null {
  try {
    const db=getDb(), active=directorClap2Binding();
    if (!db || !active) return null;
    const rows=db.prepare('SELECT id,historical_state FROM clap2_recordings').all() as {id:string;historical_state:string}[];
    const coverage=new Map<string,'complete'|'unavailable'>();
    for (const row of rows) {
      if (row.historical_state==='complete') coverage.set(row.id,'complete');
      else if(row.historical_state==='unreadable') coverage.set(row.id,'unavailable');
    }
    return coverage;
  } catch { return null; }
}

async function buildCatalogueLandscape(cohort: Awaited<ReturnType<typeof catalogueCohort>>, at:number,
  recentIds:ReadonlySet<string>) {
  if(!cohort)return {status:'unavailable' as const, note:'Required source or exclusion resolution unavailable; no catalogue counts inferred.'};
  const history=library.cachedLastAiredInfo();
  const statistics=summarizeDirectorCatalogue(cohort.tracks,{at,history,recentIds,clap2:catalogueClap2Coverage()});
  return { status:cohort.playlistStatus==='partial_or_unavailable'||cohort.unmirroredAnchors>0?'partial' as const:'observed' as const,
    scope:cohort.future?'upcoming_structural_repertoire':'current_configured_repertoire',
    source:cohort.origin, playlistStatus:cohort.playlistStatus, mirrorAvailable:cohort.mirrorAvailable,
    counts:cohort.counts, resolvedAnchorRecordings:cohort.anchorCount, unmirroredAnchors:cohort.unmirroredAnchors, statistics,
    note:'Full observed distinct-ID cohort, not an exact next-pick pool. Configured strict locks are applied without Picker genre-resolution or coverage relaxation; queue, cooldowns, starvation fallback and runtime availability are not simulated. Current blocklist context only applies to the current show; future scoped and seasonal rules are not evaluated. Cached airing history can be absent or stale.' };
}

/** Incoming show planning has its own repertoire, never the outgoing sample. */
export async function upcomingCatalogueLandscape(show:any, at:number) {
  if(!show)return null;
  try {
    const cohort=await catalogueCohort(show,true);
    const landscape=await buildCatalogueLandscape(cohort,at,new Set());
    // Do not compare an incoming show to a guessed future predecessor.
    const acoustic=cohort?await readClap2CatalogueLandscape(cohort.tracks.map(t=>t.id),null,directorClap2Binding,undefined,moodVocabHash()):null;
    const essentia = cohort ? await readEssentiaCatalogueLandscape(getEssentiaReader(), {upcoming:cohort.tracks.map(t=>t.id)}) : null;
    const atlasScopes:EssentiaCatalogueScopes=cohort?{upcoming:cohort.tracks.map(t=>t.id)}:{};
    return {landscape,acoustic,essentia,atlasScopes};
  } catch { return {landscape:{status:'unavailable' as const,note:'Upcoming repertoire read failed.'},acoustic:null,essentia:null,atlasScopes:{} as EssentiaCatalogueScopes}; }
}

/** Same resolved agent-discovery scope as the Picker, with no tool cap or
 * attempt-local seen exclusions. This is a snapshot, not a future reservation. */
export async function buildDirectorSelectableLandscape(show: ReturnType<typeof settings.resolveActiveShow>,
  recency: CatalogueRecencySource | undefined, historyIds: ReadonlySet<string>,
  captureScopes?: (scopes: EssentiaCatalogueScopes) => void) {
  const unavailable = (note:string) => ({status:'unavailable' as const,note});
  if(!recency)return unavailable('No live queue recency source.');
  const capturedAt=Date.now(), deadline=performance.now()+8000;
  try {
    const scope=await optionalRead(resolveAutonomousCatalogueScope(recency,()=>show),8000);
    if(!scope || !scope.sourceComplete || performance.now()>=deadline)
      return unavailable('Incomplete source resolution or deadline.');
    const db=getDb(), nonce=getDbNonce();
    if(!db)return unavailable('Library mirror unavailable.');
    const result=await readPickerEvidenceCohort(scope,()=>new Set<string>(),deadline);
    if(result.status!=='complete' || getDb()!==db || getDbNonce()!==nonce ||
      JSON.stringify(settings.resolveActiveShow())!==JSON.stringify(show))
      return unavailable('Cohort read incomplete or show/library changed.');
    const history=library.cachedLastAiredInfo(), clap2=catalogueClap2Coverage();
    const opts={at:capturedAt,history,recentIds:historyIds,clap2};
    captureScopes?.({currentDiscovery:result.eligible.map(t=>t.id),hardPolicyCeiling:result.hard.map(t=>t.id)});
    const relaxed=result.eligible.some(t=>scope.recentIds.has(t.id)||scope.recentKeys.has(trackKey(t)));
    return {status:result.missing?'partial' as const:'observed' as const,
      scope:'whole_observed_agent_discovery_cohort', capturedAt:new Date(capturedAt).toISOString(),
      missingMirrorRows:result.missing, trackRecencyHours:scope.trackRecencyHours,
      hardNoRepeatWindow:scope.hardNoRepeatWindow, wholeCohortRelaxedTimeRecency:relaxed,
      resolvedLocks:{genres:scope.genreLock,eras:scope.eraLock,moods:scope.moodLock,energies:scope.energyLock,
        vocals:scope.vocalLock,minTrackSec:scope.minTrackSec,playlist:scope.playlistLock!==null},
      currentDiscovery:summarizeDirectorCatalogue(result.eligible,opts),
      hardPolicyCeiling:summarizeDirectorCatalogue(result.hard,opts),
      note:'Same observed mirror source and resolved agent scope as whole-cohort Picker evidence. The hard ceiling excludes tracks blocked by hard no-repeat but does not enforce the relaxable time window; individual tools can relax time recency on starvation. Queue/history are snapshots, not atomic. Artist/album admission guards, request overrides, fallback picker and future airtime are not simulated. No reservation or guaranteed next pick.'};
  } catch {return unavailable('Selectable cohort read failed.');}
}

/** Independent Director read; no media reads or authority over the queue. */
export async function buildDirectorEvidence(
  show: any, verified: VerifiedAirplayContext, at: number,
  reader: EssentiaReader | null = getEssentiaReader(),
  recency?: CatalogueRecencySource,
) {
  let cohort: Awaited<ReturnType<typeof catalogueCohort>> = null;
  try { cohort=await catalogueCohort(show); } catch { /* unavailable */ }
  const historyIds = new Set(verified.details.map(h => h.trackId).filter((id): id is string => !!id));
  const floor=cohort?.tracks ?? [];
  const origin=cohort?.origin ?? 'unavailable';
  const playlistStatus=cohort?.playlistStatus ?? 'unavailable';
  const catalogueLandscape=await buildCatalogueLandscape(cohort,at,historyIds).catch(()=>({status:'unavailable' as const,note:'Catalogue summary failed.'}));
  // Detailed model profiles stay small; they no longer determine the scope
  // or count of the statistical repertoire. Retain final exact-row checks.
  const preview=chooseDirectorCatalogueSample(floor,show,historyIds,at,48)
    .map(t=>{try{return library.slimById(t.id)??t;}catch{return t;}});
  const safe=blocklist.rejectBlocked(preview);
  const strictSafe=show?.filtersStrict?applyStrictLocks(safe,{
    genres:show.genres??[],eras:show.eras??[],moods:show.moods??[],energies:show.energies??[],vocals:show.vocals||'',
  },{starve:true}):safe;
  const selected=applyTrackFloor(strictSafe,settings.effectiveMinTrackSec(show),{starve:true}).slice(0,MAX_CATALOGUE);
  // Retain prior-show starts as history with their explicit showScope; only
  // the separate trajectory inspector restricts its window to this movement.
  const recent = verified.details.filter(h => h.trackId).slice(0, MAX_HISTORY);
  let essentiaScopes: EssentiaCatalogueScopes = cohort ? {configured:floor.map(t=>t.id)} : {};
  const [catalogueClap2, evidence, clap2, selectableLandscape] = await Promise.all([
    // Keep result order aligned with the existing readers below.
    cohort ? readClap2CatalogueLandscape(floor.map(t=>t.id),verified.details[0]?.trackId??null,directorClap2Binding,undefined,moodVocabHash()) : Promise.resolve(null),
    readVerifiedModelProfiles([...recent.map(h => h.trackId!), ...selected.map(t => t.id)], reader),
    readDirectorClap2(verified.details.slice(0, MAX_HISTORY).map(h => ({ ref: h.historyRef, id: h.trackId, at: h.at })),
      selected.map((t,i) => ({ ref: `C${i+1}`, id: t.id })), directorClap2Binding),
    buildDirectorSelectableLandscape(show,recency,historyIds,scopes=>{essentiaScopes={...essentiaScopes,...scopes};}),
  ]);
  const essentiaLandscape = await readEssentiaCatalogueLandscape(reader,essentiaScopes);
  const profile = (id: string): { status: 'verified' | 'missing'; data: ReturnType<typeof maximalMusicEvidence> | null } => {
    const row = evidence.profiles.get(id);
    return row ? { status: 'verified', data: maximalMusicEvidence(row) } : { status: 'missing', data: null };
  };
  return {
    source: 'read_only_verified_airplay_and_library_preview',
    coverage: { lookup: evidence.status, missingOrUnavailableIds: recent.length + selected.length -
        [...recent.map(h => h.trackId!), ...selected.map(t => t.id)].filter(id => evidence.profiles.has(id)).length,
      historyStarts: recent.length, catalogueSampled: selected.length,
      catalogueFilteredCount: cohort ? floor.length : null, catalogueOrigin: origin, playlistStatus },
    lookupFailures: evidence.failures,
    catalogueLandscape,
    selectableLandscape,
    essentiaLandscape,
    // Private IDs for one union query; never passed to the prompt projection.
    atlasScopes:essentiaScopes,
    catalogueClap2,
    clap2,
    meaning: 'Native, uncalibrated sparse Essentia windows; absence is unknown, not a zero. Catalogue samples are NOT reservations, guaranteed eligibility, or verified airplay.',
    verifiedHistory: recent.map(h => ({ ...h.entry, acoustic: profile(h.trackId!) })),
    candidatePalette: selected.map((track, i) => ({ ...candidateFacts(track, i), acoustic: profile(track.id) })),
  };
}
