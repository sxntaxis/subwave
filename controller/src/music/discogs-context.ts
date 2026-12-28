// Pure Discogs400 context. No genre tag or ranking authority.
export const ROLES = ['start', 'early', 'middle', 'late', 'finish'] as const;
export type Profile = {
  generation: string;
  classes: readonly string[];
  bounds: readonly (readonly [number, number])[];
  scores: readonly (readonly number[])[];
};

export function validate(p: Profile): void {
  if (!p.generation || p.classes.length !== 400 || new Set(p.classes).size !== 400 ||
      p.classes.some(c => c.split('---').length !== 2 || c.split('---').some(s => !s.trim())) ||
      p.bounds.length !== 5 || p.scores.length !== 5) throw new Error('invalid profile');
  const seen = new Map<string, readonly number[]>();
  for (let i = 0; i < 5; i++) {
    const b = p.bounds[i], s = p.scores[i];
    if (b.length !== 2 || !b.every(Number.isSafeInteger) || b[0] < 0 || b[1] <= b[0] ||
        s.length !== 400 || s.some(v => !Number.isFinite(v) || v < 0 || v > 1)) throw new Error('invalid window');
    const k = b.join(':');
    const prev = seen.get(k);
    if (prev && prev.some((v,j) => v !== s[j])) throw new Error('inconsistent repeated window');
    seen.set(k,s);
  }
}

export function means(p: Profile): number[] {
  validate(p);
  const seen = new Set<string>();
  const out = Array<number>(400).fill(0);
  p.bounds.forEach((b,i) => {
    const k = b.join(':');
    if (seen.has(k)) return;
    seen.add(k);
    p.scores[i].forEach((v,j) => { out[j] += v; });
  });
  return out.map(v => v / seen.size);
}

function cosine(a: readonly number[], b: readonly number[]): number | null {
  let dot=0, aa=0, bb=0;
  for (let i=0;i<a.length;i++) { dot+=a[i]*b[i]; aa+=a[i]*a[i]; bb+=b[i]*b[i]; }
  return aa && bb ? Math.max(0,Math.min(1,dot/Math.sqrt(aa*bb))) : null;
}

export function compare(from: Profile, to: Profile) {
  const a=means(from), b=means(to);
  if (from.generation!==to.generation || from.classes.some((c,i)=>c!==to.classes[i]))
    throw new Error('generation/class mismatch');
  return {
    identity: cosine(a,b),
    finishToStart: cosine(from.scores[4],to.scores[0]),
    alignedTrajectory: cosine(from.scores.flat(),to.scores.flat()),
  };
}

// Bounded LLM presentation only; all 2000 scores remain available to computation.
export function describe(p: Profile, limit=5) {
  const m=means(p);
  if (!Number.isSafeInteger(limit) || limit<1 || limit>400) throw new Error('invalid limit');
  const order=(s: readonly number[])=>s.map((v,i)=>({v,i})).filter(x=>x.v>0)
    .sort((a,b)=>b.v-a.v || a.i-b.i).slice(0,limit)
    .map(x=>({genre:p.classes[x.i],score:Number(x.v.toFixed(4))}));
  return {generation:p.generation, identity:order(m),
    windows:ROLES.map((role,i)=>({role,genres:order(p.scores[i])}))};
}
