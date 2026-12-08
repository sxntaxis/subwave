// Read-only evidence for the Director's existing verified starts and bounded
// catalogue preview. Never a queue, a new candidate source, or a measured mix.
import { CLAP2_GENERATION, assertClap2Header, decodeStoredClap2Evidence,
  type StagedAcousticEvidence } from './clap2-generation-store.js';
import { sampledClap2Development, type FinalistSnapshot } from './clap2-finalist-evidence.js';
import { endpointCosine, identityCosine } from './clap2-temporal.js';
import type { Clap2ActivationBinding } from './clap2-active-binding.js';
import { readClap2Snapshot } from './clap2-finalist-runtime.js';

export interface DirectorClap2History { ref: string; id: string | null; at: string }
export interface DirectorClap2Candidate { ref: string; id: string }
export const sameClap2Binding = (a: Clap2ActivationBinding | null, b: Clap2ActivationBinding | null) =>
  !!a && !!b && a.path === b.path && a.generation === b.generation && a.token === b.token && a.activationToken === b.activationToken;

function cohort(history: readonly DirectorClap2History[], candidates: readonly DirectorClap2Candidate[]) {
  if (history.length > 12 || candidates.length > 12 ||
      history.some((h,i) => h.ref !== `H${i+1}` || !Number.isFinite(Date.parse(h.at)) ||
        (h.id !== null && (!h.id || h.id.length > 256))) ||
      candidates.some((c,i) => c.ref !== `C${i+1}` || !c.id || c.id.length > 256)) return null;
  return [...new Set([...history.map(h => h.id), ...candidates.map(c => c.id)].filter((id): id is string => id !== null))];
}

export function projectDirectorClap2(snapshot: FinalistSnapshot, history: readonly DirectorClap2History[],
  candidates: readonly DirectorClap2Candidate[]) {
  const ids = cohort(history, candidates);
  if (!ids?.length || snapshot.generation !== CLAP2_GENERATION || !Array.isArray(snapshot.rows) ||
      snapshot.rows.length !== ids.length || snapshot.rows.some((r,i) => r.id !== ids[i] || !Array.isArray(r.windows) || r.windows.length > 5)) return null;
  assertClap2Header(snapshot.header);
  const rows = new Map<string, StagedAcousticEvidence>();
  for (const row of snapshot.rows) rows.set(row.id, decodeStoredClap2Evidence(row.id,row.recording,row.windows));
  const read = (id: string | null) => id ? rows.get(id) : undefined;
  const describe = (ref: string, id: string | null) => {
    const r = read(id);
    return r?.status === 'available' ? { ref, status: 'available' as const, sampled_development: sampledClap2Development(r.temporal) }
      : { ref, status: r?.status ?? 'unknown' };
  };
  const pair = (from: string | null, to: string | null) => {
    const a = read(from), b = read(to);
    if (!from || !to || from === to || a?.status !== 'available' || b?.status !== 'available') return null;
    return { identity_cosine: identityCosine(a.identity,b.identity,CLAP2_GENERATION),
      finish_to_start_cosine: endpointCosine(a.temporal,b.temporal,CLAP2_GENERATION) };
  };
  // History is newest first. Missing IDs/timestamps never bridge over a start.
  const observedPairs: { from_ref: string; to_ref: string; identity_cosine: number | null; finish_to_start_cosine: number | null }[] = [];
  for (let i=history.length-1; i>0; i--) {
    const older=history[i], newer=history[i-1];
    if (Date.parse(older.at) >= Date.parse(newer.at)) continue;
    const p = pair(older.id,newer.id);
    if (p) observedPairs.push({from_ref:older.ref,to_ref:newer.ref,...p});
  }
  const latest = history[0];
  return { generation: CLAP2_GENERATION,
    note: 'CLAP2 sparse sampled recordings, not measured mixer overlaps or continuous energy curves. Cosines are acoustic similarity, not quality, energy or probability. RMS is not perceptual loudness. Preview records are not future plays.',
    history: history.filter(h => h.id !== null).map(h => describe(h.ref,h.id)),
    adjacent_recorded_start_pairs: observedPairs,
    catalogue: candidates.map(c => ({...describe(c.ref,c.id),
      latest_history_ref: latest?.id ? latest.ref : null,
      sampled_pair: latest ? pair(latest.id,c.id) : null})),
  };
}

export async function readDirectorClap2(history: readonly DirectorClap2History[], candidates: readonly DirectorClap2Candidate[],
  binding: () => Clap2ActivationBinding | null, query: typeof readClap2Snapshot = readClap2Snapshot) {
  try {
    const ids=cohort(history,candidates); if (!ids?.length) return null;
    const initial=binding(); if (!initial || initial.generation !== CLAP2_GENERATION) return null;
    const snapshot=await query(initial,ids,1500);
    if (!snapshot || !sameClap2Binding(initial,binding())) return null;
    const evidence=projectDirectorClap2(snapshot,history,candidates);
    return evidence ? { binding: initial, evidence } : null;
  } catch { return null; }
}
