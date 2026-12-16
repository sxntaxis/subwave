// Read-only mandatory preflight for resolved strict playlist picks. No LLM,
// queue mutations, new IDs, source media reads or cross-generation vectors.
import * as library from './library.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getDb, getDbNonce } from './library-db.js';
import { readClap2Activation } from './clap2-active-binding.js';
import { readClap2Snapshot } from './clap2-finalist-runtime.js';
import { CLAP2_GENERATION, assertClap2Header, decodeStoredClap2Evidence } from './clap2-generation-store.js';
import { endpointCosine, identityCosine } from './clap2-temporal.js';
import { readVerifiedModelProfiles } from './music-evidence-reader.js';
import { compareMusicalEvidence, type MusicEvidenceV2 } from './musical-evidence-v2.js';
import { emptyContinuityAxes, metadataContinuity, rankContinuity, CONTINUITY_SLATE_SIZE, CONTINUITY_DETAIL_SIZE,
  type ContinuityAxes, type ContinuityMotion, type ContinuityRow } from './continuity-rank.js';
import { freshness, lastAiredMsOf } from './airing.js';
import { logEvent } from '../observability/events.js';

export const continuityEnabled = () => process.env.SUBWAVE_CONTINUITY_V1 === '1';
const binding = () => { const db = getDb(); return db ? readClap2Activation(db, getDbNonce()) : null; };
const liveIO = { binding, snapshot: readClap2Snapshot, profiles: readVerifiedModelProfiles,
  analysis: library.bpmKeyFor, aired: library.lastAiredInfo };
const fixtureIO = new AsyncLocalStorage<typeof liveIO>();
export function withContinuityFixtureForTest<T>(io: typeof liveIO, run: () => T): T {
  return fixtureIO.run(io, run);
}
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const round = (v: number | null) => v === null ? null : Math.round(v * 10000) / 10000;
const native = 'model native; see metadata';
function endpointLabels(profile: MusicEvidenceV2, modelId: string, role: 'opening' | 'ending') {
  const windows = profile.windows.filter(w => w.role === role);
  if (windows.length !== 1) return new Map<string, number>();
  const labels = new Map<string, number>();
  const seen = new Set<string>();
  for (const o of windows[0].outputs) {
    if (o.modelId !== modelId) continue;
    if (seen.has(o.label)) { labels.delete(o.label); continue; }
    seen.add(o.label);
    if (o.validity === 'valid' && !o.missingReason && o.nativeScale === native && finite(o.value) && o.value >= 0 && o.value <= 1)
      labels.set(o.label, o.value);
  }
  return labels;
}
function labelDelta(a: MusicEvidenceV2, b: MusicEvidenceV2, modelId: string, label: string) {
  const x = endpointLabels(a, modelId, 'ending').get(label), y = endpointLabels(b, modelId, 'opening').get(label);
  return x === undefined || y === undefined ? null : y - x;
}
function familyDistance(a: MusicEvidenceV2, b: MusicEvidenceV2, modelId: string) {
  const x = endpointLabels(a, modelId, 'ending'), y = endpointLabels(b, modelId, 'opening');
  const d = [...x].flatMap(([label, v]) => y.has(label) ? [Math.abs(v - y.get(label)!)] : []);
  return d.length ? d.reduce((s, v) => s + v, 0) / d.length : null;
}
function essentiaAxes(a: MusicEvidenceV2 | undefined, b: MusicEvidenceV2 | undefined): Partial<ContinuityAxes> {
  if (!a || !b || a.modelsHash !== b.modelsHash) return {};
  const c = compareMusicalEvidence(a, b, { sameShow: true, predecessorReliable: true, request: false });
  return { arousalDelta: c.arousalChange, valenceDelta: c.valenceChange,
    danceabilityDelta: labelDelta(a, b, 'danceability-discogs-effnet-1', 'danceable'),
    voiceDelta: c.dimensions?.voice.change ?? null, brightnessDelta: c.dimensions?.timbre.change ?? null,
    instrumentDistance: familyDistance(a, b, 'mtg_jamendo_instrument-discogs-effnet-1'),
    moodDistance: familyDistance(a, b, 'mtg_jamendo_moodtheme-discogs-effnet-1') };
}
export interface ContinuityEvidence {
  predecessorId: string | null;
  provenance: 'intended_adjacent_pair_not_verified_airplay' | 'no_predecessor';
  rank: number;
  fullCohortCount: number;
  detailCohortCount: number;
  axes: ContinuityAxes;
  score: number | null;
  coverage: number;
  boundaryRank: number | null;
  identityRank: number | null;
  largestRankedAxisPenalty: number | null;
  motion: ContinuityMotion;
  clap2Status: 'available' | 'partial' | 'unavailable' | 'no_predecessor';
  essentiaStatus: 'available' | 'partial' | 'unavailable' | 'no_predecessor';
}
export type ContinuityCandidate<T> = T & { continuity_evidence: ContinuityEvidence };
export async function prepareContinuitySlate<T extends { id?: string | null; artist?: string | null; title?: string | null }>(
  eligible: readonly T[], predecessor: { id?: string | null } | null, motion: ContinuityMotion, maxElapsedMs: number | null = null,
): Promise<ContinuityCandidate<T>[]> {
  const io = fixtureIO.getStore() ?? liveIO;
  const started = performance.now();
  const deadline = started + Math.max(0, Math.min(23000, maxElapsedMs ?? 23000));
  const clapDeadline = Math.min(deadline, started + 8000);
  const predecessorId = predecessor?.id || null;
  const unique = new Map<string, T>();
  for (const t of eligible) if (t.id && t.id !== predecessorId && !unique.has(t.id)) unique.set(t.id, t);
  const aired = io.aired();
  const now = Date.now();
  const anchor = predecessorId ? io.analysis(predecessor) : null;
  const rows: ContinuityRow<T>[] = [...unique].map(([id, item]) => ({ id, item,
    axes: { ...emptyContinuityAxes(), ...metadataContinuity(anchor, io.analysis(item)) },
    freshness: freshness(lastAiredMsOf(item, aired), now) }));
  if (!rows.length) return [];
  let clap2Status: ContinuityEvidence['clap2Status'] = predecessorId ? 'unavailable' : 'no_predecessor';
  let compared = 0;
  let comparedBinding: ReturnType<typeof binding> = null;
  if (predecessorId) {
    try {
      const initial = io.binding();
      if (initial) {
        // One read-only native snapshot for the whole ordinary show. For
        // exceptionally large future pools, explicit exact-ID chunks. All
        // chunks are fenced to the same active generation; reject all on
        // binding change. Never replace an unread chunk with a random sample.
        const staged = new Map<string, { identityCosine: number; endpointCosine: number }>();
        let failed = false;
        for (let offset = 0; offset < rows.length; offset += 4096) {
          const ids = [predecessorId, ...rows.slice(offset, offset + 4096).map(r => r.id)];
          const remaining = Math.floor(clapDeadline - performance.now());
          if (remaining <= 0) break;
          const snapshot = await io.snapshot(initial, ids, remaining, 'continuity');
          const current = io.binding();
          if (!current || current.token !== initial.token || current.path !== initial.path || current.activationToken !== initial.activationToken) {
            failed = true; break;
          }
          if (!snapshot || snapshot.generation !== CLAP2_GENERATION || snapshot.rows.length !== ids.length
            || snapshot.rows.some((r, i) => r.id !== ids[i] || !Array.isArray(r.windows) || r.windows.length > 5)) continue;
          assertClap2Header(snapshot.header);
          const previous = decodeStoredClap2Evidence(predecessorId, snapshot.rows[0].recording, snapshot.rows[0].windows);
          if (previous.status !== 'available') continue;
          for (const row of snapshot.rows.slice(1)) {
            const candidate = decodeStoredClap2Evidence(row.id, row.recording, row.windows);
            if (candidate.status !== 'available') continue;
            const identity = identityCosine(previous.identity, candidate.identity, CLAP2_GENERATION);
            const boundary = endpointCosine(previous.temporal, candidate.temporal, CLAP2_GENERATION);
            if (identity !== null && boundary !== null) staged.set(row.id, { identityCosine: identity, endpointCosine: boundary });
          }
        }
        const final = io.binding();
        if (!failed && final?.token === initial.token && final.path === initial.path && final.activationToken === initial.activationToken) {
          for (const r of rows) Object.assign(r.axes, staged.get(r.id) ?? {});
          compared = staged.size;
          comparedBinding = initial;
          clap2Status = compared === rows.length ? 'available' : compared ? 'partial' : 'unavailable';
        }
      }
    } catch { /* explicit degraded status; metadata comparison remains */ }
  }
  const base = rankContinuity(rows, motion);
  const rankBasis = new Map(base.map(r => [r.id, r.continuity]));
  const detailed = base.slice(0, CONTINUITY_DETAIL_SIZE);
  let essentiaStatus: ContinuityEvidence['essentiaStatus'] = predecessorId ? 'unavailable' : 'no_predecessor';
  let detailedCompared = 0, detailedComplete = 0;
  if (predecessorId && deadline - performance.now() >= 1000) {
    try {
      // Existing source-verified physical reader, with its native envelope.
      // Mandatory for the entire detailed slate, including its predecessor.
      const found = await io.profiles([predecessorId, ...detailed.map(r => r.id)], undefined, Math.floor(deadline - performance.now()));
      const previous = found.profiles.get(predecessorId);
      for (const r of detailed) {
        const axes = essentiaAxes(previous, found.profiles.get(r.id));
        if (Object.values(axes).some(v => v !== null)) detailedCompared++;
        if (Object.keys(axes).length === 7 && Object.values(axes).every(v => v !== null)) detailedComplete++;
        Object.assign(r.axes, axes);
      }
      essentiaStatus = detailedComplete === detailed.length ? 'available' : detailedCompared ? 'partial' : 'unavailable';
    } catch { /* explicit degraded status; no optional LLM tool dependency */ }
  }
  // Never return a slate derived from a generation that changed during the
  // second-stage read. Caller retries through its normal fallback path.
  if (comparedBinding) {
    const current = io.binding();
    if (!current || current.path !== comparedBinding.path || current.token !== comparedBinding.token
        || current.activationToken !== comparedBinding.activationToken) {
      logEvent('pick.continuity_preflight', { predecessorId, eligible: rows.length, status: 'binding_changed', offered: 0 });
      return [];
    }
  }
  const ranked = rankContinuity(detailed, motion, rankBasis).slice(0, CONTINUITY_SLATE_SIZE);
  const result = ranked.map((r, i) => ({ ...r.item, continuity_evidence: {
    predecessorId, provenance: predecessorId ? 'intended_adjacent_pair_not_verified_airplay' as const : 'no_predecessor' as const,
    rank: i + 1, fullCohortCount: rows.length, detailCohortCount: detailed.length,
    axes: Object.fromEntries(Object.entries(r.axes).map(([key, value]) => [key, round(value)])) as unknown as ContinuityAxes,
    score: round(r.continuity.score), coverage: round(r.continuity.coverage)!,
    boundaryRank: round(r.continuity.boundaryRank), identityRank: round(r.continuity.identityRank),
    largestRankedAxisPenalty: round(r.continuity.largestRankedAxisPenalty), motion, clap2Status, essentiaStatus,
  } }));
  logEvent('pick.continuity_preflight', { predecessorId, eligible: rows.length, clap2Compared: compared,
    detailCandidates: detailed.length, essentiaCompared: detailedCompared, essentiaComplete: detailedComplete, offered: result.length,
    clap2Status, essentiaStatus, motion, elapsedMs: Math.round(performance.now() - started),
    // IDs only, no audio, raw features, lyrics, private paths or tokens.
    offeredIds: result.map(r => r.id) });
  return result;
}
