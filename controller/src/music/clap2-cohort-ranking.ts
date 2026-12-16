// Relative evidence for an explicitly admitted cohort. Not an eligibility rule
// or a calibrated utility. Do not blend these ranks into legacy CLAP weights.
import { CLAP2_GENERATION, assertClap2Header, decodeStoredClap2Evidence } from './clap2-generation-store.js';
import type { FinalistSnapshot } from './clap2-finalist-evidence.js';
import { endpointCosine, identityCosine } from './clap2-temporal.js';

const validId = (id: string) => typeof id === 'string' && id.length > 0 && id.length <= 256;
export function rankingCohortIds(candidates: readonly string[], predecessor: string | undefined, recent: readonly string[]) {
  if (!candidates.length || candidates.length > 256 || candidates.some(id => !validId(id)) ||
      new Set(candidates).size !== candidates.length || (predecessor !== undefined && !validId(predecessor)) ||
      recent.length > 5 || recent.some(id => !validId(id))) return null;
  return [...new Set([...candidates, ...(predecessor ? [predecessor] : []), ...recent])];
}

// Midrank in the observed cohort: ties get equal ranks; a single valid row
// has no comparative standing. Missing evidence is never the worst rank.
export function observedMidranks(values: readonly (number | null)[], higherIsPreferred: boolean) {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return { observed: valid.length, ranks: values.map(v => {
    if (v === null || !Number.isFinite(v) || valid.length < 2) return null;
    let below = 0, equal = 0;
    for (const x of valid) {
      if (x === v) equal++;
      else if (higherIsPreferred ? x < v : x > v) below++;
    }
    return (below + equal / 2) / valid.length;
  }) };
}

export function projectClap2CohortRanking(snapshot: FinalistSnapshot, candidates: readonly string[],
  predecessor: string | undefined, recent: readonly string[]) {
  const ids = rankingCohortIds(candidates, predecessor, recent);
  if (!ids || snapshot.generation !== CLAP2_GENERATION || !Array.isArray(snapshot.rows) ||
      snapshot.rows.length !== ids.length || snapshot.rows.some((r,i) => r.id !== ids[i] ||
        !Array.isArray(r.windows) || r.windows.length > 5)) return null;
  assertClap2Header(snapshot.header);
  const rows = new Map(snapshot.rows.map(r => [r.id, decodeStoredClap2Evidence(r.id,r.recording,r.windows)]));
  const previous = predecessor ? rows.get(predecessor) : undefined;
  const recentIds = [...new Set(recent)];
  // Every novelty comparison uses the same observed, distinct history cohort.
  // Self-history is not counted as acoustic novelty; those candidates get null.
  const history = recentIds.flatMap(id => {
    const r = rows.get(id);
    return r?.status === 'available' ? [{id,identity:r.identity}] : [];
  });
  const measures = candidates.map(id => {
    const r = rows.get(id);
    const base = {id, status:r?.status ?? 'unknown', identity_cosine:null as number|null,
      finish_to_start_cosine:null as number|null, max_recent_identity_cosine:null as number|null};
    if (r?.status !== 'available') return base;
    if (id !== predecessor && previous?.status === 'available') {
      base.identity_cosine = identityCosine(previous.identity,r.identity,CLAP2_GENERATION);
      base.finish_to_start_cosine = endpointCosine(previous.temporal,r.temporal,CLAP2_GENERATION);
    }
    if (history.length >= 2 && !history.some(h => h.id === id)) {
      const similarities = history.map(h => identityCosine(h.identity,r.identity,CLAP2_GENERATION));
      if (similarities.every((s): s is number => s !== null)) base.max_recent_identity_cosine = Math.max(...similarities);
    }
    return base;
  });
  const identity = observedMidranks(measures.map(r => r.identity_cosine),true);
  const boundary = observedMidranks(measures.map(r => r.finish_to_start_cosine),true);
  const novelty = observedMidranks(measures.map(r => r.max_recent_identity_cosine),false);
  return {generation:CLAP2_GENERATION, cohort_count:candidates.length,
    recent_distinct_requested:recentIds.length, recent_distinct_observed:history.length,
    observed_counts:{identity:identity.observed,boundary:boundary.observed,novelty:novelty.observed},
    note:'Relative midranks among observed members of this supplied cohort only. Higher identity and boundary ranks mean greater similarity; higher novelty rank means lower maximum recent identity similarity. Not probabilities, transition quality, energy, or an overall ranking. Missing comparisons are unknown.',
    candidates:measures.map((r,i) => ({...r, identity_similarity_midrank:identity.ranks[i],
      boundary_similarity_midrank:boundary.ranks[i], novelty_midrank:novelty.ranks[i]}))};
}
