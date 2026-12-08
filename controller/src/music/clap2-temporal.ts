// Pure CLAP2 temporal evidence. No storage, eligibility, or ranking authority.
// The caller must admit only source-verified rows of the active generation.
// Scores are raw cosine, not probabilities, energy, or transition guarantees.
export const CLAP2_DIM = 640;
export const CLAP2_ROLES = ['start', 'early', 'middle', 'late', 'finish'] as const;
export type WindowRole = typeof CLAP2_ROLES[number];
export interface AcousticVector {
  readonly generation: string;
  readonly values: Float32Array;
}
export interface AcousticWindow {
  readonly role: WindowRole;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly vector: Float32Array;
  readonly rawNorm: number;
  readonly rmsLinear: number;
}
export interface TemporalRecording {
  readonly id: string;
  readonly generation: string;
  readonly sourceFrames: number;
  readonly sampleRateHz: number;
  readonly sourceChannels: number;
  readonly windows: readonly AcousticWindow[];
}
export interface WindowAffinity {
  readonly role: WindowRole;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly cosine: number;
}
const positiveInteger = (x: number) => Number.isSafeInteger(x) && x > 0;

function validVector(v: Float32Array): boolean {
  if (!(v instanceof Float32Array) || v.length !== CLAP2_DIM) return false;
  let sq = 0;
  for (const x of v) {
    if (!Number.isFinite(x)) return false;
    sq += x * x;
  }
  return Math.abs(Math.sqrt(sq) - 1) <= 1e-5;
}

// Python round() uses ties-to-even. Reproduce the frozen source-frame policy.
function roundEven(x: number): number {
  const lo = Math.floor(x);
  return x - lo === 0.5 ? lo + lo % 2 : Math.round(x);
}

export function validTemporalRecording(r: TemporalRecording, generation: string): boolean {
  if (!generation || !r.id || r.generation !== generation ||
      !positiveInteger(r.sourceFrames) || !positiveInteger(r.sampleRateHz) ||
      !positiveInteger(r.sourceChannels) || r.windows.length !== 5) return false;
  const width = Math.min(r.sourceFrames, 10 * r.sampleRateHz);
  if (!positiveInteger(width)) return false;
  const last = r.sourceFrames - width;
  const starts = [0, ...[0.2, 0.5, 0.8].map(f =>
    Math.max(0, Math.min(last, roundEven(f * r.sourceFrames - width / 2)))), last];
  return r.windows.every((w, i) => w.role === CLAP2_ROLES[i] &&
    w.startFrame === starts[i] && w.endFrame === starts[i] + width &&
    Number.isFinite(w.rawNorm) && w.rawNorm > 0 &&
    Number.isFinite(w.rmsLinear) && w.rmsLinear >= 0 && validVector(w.vector));
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < CLAP2_DIM; i++) {
    dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i];
  }
  return Math.max(-1, Math.min(1, dot / Math.sqrt(aa * bb)));
}

export function identityCosine(a: AcousticVector, b: AcousticVector, generation: string): number | null {
  if (!generation || a.generation !== generation || b.generation !== generation ||
      !validVector(a.values) || !validVector(b.values)) return null;
  return cosine(a.values, b.values);
}

// Caller supplies the immediate predecessor, not an inferred history anchor.
// This samples the stored endpoints, not the actual crossfade/stem mix interval.
export function endpointCosine(outgoing: TemporalRecording, incoming: TemporalRecording,
  generation: string): number | null {
  if (!validTemporalRecording(outgoing, generation) || !validTemporalRecording(incoming, generation)) return null;
  return cosine(outgoing.windows[4].vector, incoming.windows[0].vector);
}

// Always retain frame ranges; repeated/overlapping observations must not be
// reported as independent coverage or as a continuously measured trajectory.
export function windowAffinities(r: TemporalRecording, query: AcousticVector,
  generation: string): readonly WindowAffinity[] | null {
  if (!validTemporalRecording(r, generation) || query.generation !== generation || !validVector(query.values)) return null;
  return r.windows.map(w => ({ role: w.role, startFrame: w.startFrame,
    endFrame: w.endFrame, cosine: cosine(w.vector, query.values) }));
}

export interface SampledCoverage {
  readonly peakCosine: number;
  readonly floorCosine: number;
  readonly distinctIntervals: number;
  readonly sampledFrames: number;
  readonly sourceFrames: number;
}

// Peak/floor are over sampled windows, NOT over all audio. Union length is
// descriptive only; no time-weighted whole-track semantic score is inferred.
export function sampledCoverage(r: TemporalRecording, query: AcousticVector,
  generation: string): SampledCoverage | null {
  const scores = windowAffinities(r, query, generation);
  if (!scores) return null;
  let sampledFrames = 0, end = 0;
  const seen = new Set<string>();
  for (const w of scores) {
    seen.add(`${w.startFrame}:${w.endFrame}`);
    sampledFrames += Math.max(0, w.endFrame - Math.max(w.startFrame, end));
    end = Math.max(end, w.endFrame);
  }
  return { peakCosine: Math.max(...scores.map(s => s.cosine)),
    floorCosine: Math.min(...scores.map(s => s.cosine)),
    distinctIntervals: seen.size, sampledFrames, sourceFrames: r.sourceFrames };
}

export interface OrderedMatch {
  readonly first: WindowAffinity;
  readonly second: WindowAffinity;
  readonly bottleneckCosine: number;
}

// An explicit A-then-B query. Require strictly ordered, nonoverlapping
// observations; never manufacture development from two copies of a short clip.
// Maximize the weaker match, with deterministic earliest-pair tie break.
// A raw score is not a classification or a thresholded positive match.
export function orderedMatch(r: TemporalRecording, first: AcousticVector,
  second: AcousticVector, generation: string): OrderedMatch | null {
  const a = windowAffinities(r, first, generation), b = windowAffinities(r, second, generation);
  if (!a || !b) return null;
  let best: OrderedMatch | null = null;
  for (const x of a) for (const y of b) {
    if (x.endFrame > y.startFrame) continue;
    const bottleneckCosine = Math.min(x.cosine, y.cosine);
    if (!best || bottleneckCosine > best.bottleneckCosine) best = { first: x, second: y, bottleneckCosine };
  }
  return best;
}
