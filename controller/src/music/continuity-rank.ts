// Continuity-first policy. The controller compares the intended adjacent pair,
// not necessarily the currently audible song. These are editorial weights,
// not learned/calibrated transition probabilities or hard music filters.
import { bpmCompat, keyCompat, parseCamelot, type Analysis } from './mix.js';

export const CONTINUITY_SLATE_SIZE = 64;
export const CONTINUITY_DETAIL_SIZE = 96;
export type ContinuityMotion = 'build' | 'release' | 'hold' | null;
export interface ContinuityAxes {
  identityCosine: number | null;
  endpointCosine: number | null;
  harmonicCompatibility: number | null;
  tempoCompatibility: number | null;
  arousalDelta: number | null;
  valenceDelta: number | null;
  danceabilityDelta: number | null;
  voiceDelta: number | null;
  brightnessDelta: number | null;
  instrumentDistance: number | null;
  moodDistance: number | null;
}
export function emptyContinuityAxes(): ContinuityAxes {
  return { identityCosine: null, endpointCosine: null, harmonicCompatibility: null,
    tempoCompatibility: null, arousalDelta: null, valenceDelta: null,
    danceabilityDelta: null, voiceDelta: null, brightnessDelta: null,
    instrumentDistance: null, moodDistance: null };
}
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const unit = (v: number) => Math.max(0, Math.min(1, v));
export function metadataContinuity(a: Analysis | null, b: Analysis): Pick<ContinuityAxes, 'harmonicCompatibility' | 'tempoCompatibility'> {
  const ka = a?.keyEnd ?? a?.key ?? null, kb = b.keyStart ?? b.key ?? null;
  return {
    harmonicCompatibility: parseCamelot(ka) && parseCamelot(kb) ? keyCompat(ka, kb) : null,
    tempoCompatibility: finite(a?.bpm) && a.bpm > 0 && finite(b.bpm) && b.bpm > 0 ? bpmCompat(a.bpm, b.bpm) : null,
  };
}
// Rank in the SAME supplied cohort, rather than treating raw cosine as a
// probability. Midranks distinguish useful local alternatives even in dense
// CLAP2 neighborhoods. Missing values remain null. O(n log n), stable ties.
function ranks(values: (number | null)[]): (number | null)[] {
  const valid = values.flatMap((value, index) => finite(value) ? [{ value, index }] : [])
    .sort((a, b) => a.value - b.value);
  const result: (number | null)[] = values.map(() => null);
  for (let i = 0; i < valid.length;) {
    let j = i + 1;
    while (j < valid.length && valid[j].value === valid[i].value) j++;
    for (let k = i; k < j; k++) result[valid[k].index] = (i + (j - i) / 2) / valid.length;
    i = j;
  }
  return result;
}
export interface ContinuityRow<T> { item: T; id: string; axes: ContinuityAxes; freshness: number }
export interface RankedContinuity<T> extends ContinuityRow<T> {
  continuity: { score: number | null; coverage: number; boundaryRank: number | null; identityRank: number | null;
    largestRankedAxisPenalty: number | null; motion: ContinuityMotion };
}
// Keep CLAP2 ranks frozen over the full first-stage cohort when comparing the
// enriched subset. The second stage must not silently redefine those ranks.
export function rankContinuity<T>(rows: readonly ContinuityRow<T>[], motion: ContinuityMotion,
  fullCohort?: ReadonlyMap<string, { boundaryRank: number | null; identityRank: number | null }>): RankedContinuity<T>[] {
  const endpoint = ranks(rows.map(r => r.axes.endpointCosine));
  const identity = ranks(rows.map(r => r.axes.identityCosine));
  return rows.map((r, i): RankedContinuity<T> => {
    const x = r.axes;
    const frozen = fullCohort?.get(r.id);
    const boundaryRank = frozen ? frozen.boundaryRank : endpoint[i];
    const identityRank = frozen ? frozen.identityRank : identity[i];
    const difference = (v: number | null, scale: number) => finite(v) ? 1 - unit(Math.abs(v) / scale) : null;
    const acoustic: [number | null, number][] = [
      [boundaryRank, .30], [identityRank, .24], [x.harmonicCompatibility, .16], [x.tempoCompatibility, .10],
      [difference(x.arousalDelta, 8), .06], [difference(x.valenceDelta, 8), .04],
      [difference(x.danceabilityDelta, 1), .025], [difference(x.voiceDelta, 1), .015],
      [difference(x.brightnessDelta, 1), .02], [difference(x.instrumentDistance, 1), .02],
      [difference(x.moodDistance, 1), .02],
    ];
    const present = acoustic.filter((t): t is [number, number] => finite(t[0]));
    const coverage = present.reduce((s, [, w]) => s + w, 0);
    const largest = present.length ? Math.max(...present.map(([v]) => 1 - unit(v))) : null;
    // Don't invent a missing measurement. Prefer covered comparisons before
    // completely unmeasured rows; relative ranking is not a hard exclusion.
    const mean = coverage ? present.reduce((s, [v, w]) => s + unit(v) * w, 0) / coverage : null;
    // Energy motion is a small signed preference, never an invitation to jump.
    const delta = x.arousalDelta;
    const directional = finite(delta) && (motion === 'build' || motion === 'release')
      ? (motion === 'build' ? 1 : -1) * Math.sign(delta) * Math.min(Math.abs(delta), 1) * .025 : 0;
    const score = mean === null ? null : unit(mean + directional);
    return { ...r, continuity: { score, coverage, boundaryRank, identityRank, largestRankedAxisPenalty: largest, motion } };
  }).sort((a, b) => {
    const x = a.continuity, y = b.continuity;
    // Rows with temporal+identity evidence precede metadata-only and unknown
    // rows. Missing evidence is a coverage tier, not a measured low score.
    const tier = (r: RankedContinuity<T>) => r.axes.endpointCosine !== null && r.axes.identityCosine !== null ? 2 : r.continuity.score !== null ? 1 : 0;
    return tier(b) - tier(a) || (y.score ?? -1) - (x.score ?? -1)
      || y.coverage - x.coverage || b.freshness - a.freshness || a.id.localeCompare(b.id);
  });
}
