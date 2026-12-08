// A journey is an in-memory retrieval hint, never a queue or admission rule.
// Bind it to the exact DB incarnation and active acoustic generation. The
// token also changes on CLAP2 evidence mutation; stale arcs are discarded.
export interface JourneyBinding {
  readonly kind: 'legacy' | 'clap2';
  readonly token: string;
  readonly nonce: string;
  readonly dimension: 512 | 640;
}
export interface JourneyWaypoint {
  readonly binding: JourneyBinding;
  readonly values: readonly number[];
}
export function journeyBinding(active: {kind:string;token:string|null;dimension:number}, nonce:string): JourneyBinding | null {
  if (!active.token || !nonce) return null;
  if (active.kind === 'legacy' && active.dimension === 512) return {kind:'legacy',token:active.token,nonce,dimension:512};
  if (active.kind === 'clap2' && active.dimension === 640) return {kind:'clap2',token:active.token,nonce,dimension:640};
  return null;
}
export function sameJourneyBinding(a: JourneyBinding | null, b: JourneyBinding | null): boolean {
  return !!a && !!b && a.kind === b.kind && a.token === b.token && a.nonce === b.nonce && a.dimension === b.dimension;
}
export function validJourneyWaypoint(w: JourneyWaypoint, active: JourneyBinding | null): boolean {
  if (!sameJourneyBinding(w.binding, active) || w.values.length !== w.binding.dimension) return false;
  let sq=0;
  for (const x of w.values) { if (!Number.isFinite(x)) return false; sq += x*x; }
  return Math.abs(Math.sqrt(sq)-1) <= 1e-5;
}
// Both synchronous admission and asynchronous result publication are fenced.
export async function searchJourneyWaypoint<T>(waypoint: JourneyWaypoint,
  current: () => JourneyBinding | null,
  search: (waypoint: JourneyWaypoint) => Promise<T[]>): Promise<T[]> {
  if (!validJourneyWaypoint(waypoint,current())) return [];
  const hits=await search(waypoint);
  return sameJourneyBinding(waypoint.binding,current()) ? hits : [];
}

export const EPS = 1e-6;

export function norm(v: number[]): number {
  let s = 0;
  for (const x of v) s += x * x;
  return Math.sqrt(s);
}

export function normalize(v: number[]): number[] {
  const n = norm(v);
  if (n < EPS) return v.slice();
  return v.map(x => x / n);
}

export function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Spherical linear interpolation at t in [0,1], staying on the unit hypersphere.
// Falls back to a normalised lerp where the sin term is ill-conditioned.
export function slerp(a: number[], b: number[], t: number): number[] {
  const ua = normalize(a);
  const ub = normalize(b);
  let d = dot(ua, ub);
  d = Math.max(-1, Math.min(1, d));
  const theta = Math.acos(d);
  if (theta < EPS) return ua.slice(); // ~parallel — already there
  const sinT = Math.sin(theta);
  if (sinT < EPS) {
    // ~antipodal: no great-circle direction. Lerp + renormalise, snapping to the
    // nearer endpoint at the midpoint so this never emits a zero vector.
    const lerp = ua.map((x, i) => x * (1 - t) + ub[i] * t);
    if (norm(lerp) < EPS) return t < 0.5 ? ua.slice() : ub.slice();
    return normalize(lerp);
  }
  const wa = Math.sin((1 - t) * theta) / sinT;
  const wb = Math.sin(t * theta) / sinT;
  return ua.map((x, i) => wa * x + wb * ub[i]);
}

// n waypoint vectors stepping from just past `start` to `end` (the last one is
// `end`). t_i = i/n for i in 1..n.
export function interpolate(start: number[], end: number[], n: number): number[][] {
  const steps = Math.max(1, Math.floor(n));
  const out: number[][] = [];
  for (let i = 1; i <= steps; i++) out.push(slerp(start, end, i / steps));
  return out;
}

// Identity-space interpolation only: no claim about energy or mix quality.
export function buildBoundWaypoints(binding: JourneyBinding, start: number[], end: number[], steps: number): JourneyWaypoint[] | null {
  if (!Number.isFinite(steps) || start.length !== binding.dimension || end.length !== binding.dimension
    || !start.every(Number.isFinite) || !end.every(Number.isFinite)
    || norm(start) < EPS || norm(end) < EPS || dot(normalize(start), normalize(end)) > 1 - 1e-4) return null;
  const waypoints = interpolate(start, end, Math.max(1, Math.min(Math.floor(steps), 8))).map(values => ({ binding, values }));
  return waypoints.every(w => validJourneyWaypoint(w, binding)) ? waypoints : null;
}
