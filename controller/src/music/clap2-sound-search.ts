// Candidate-only sound search. The active generation owner must supply the
// library path and binding token; this module never selects a live generation.
import { Worker } from 'node:worker_threads';
import { CLAP2_GENERATION } from './clap2-generation-store.js';
import type { Clap2EncoderClient } from './clap2-encoder-client.js';
import { identityCosine, type AcousticVector } from './clap2-temporal.js';
export interface Clap2SearchBinding { path: string; generation: string; token: string; activationToken?: string }
export interface Clap2SoundHit { id: string; similarity: number }
export type Clap2SoundResult = { status: 'available'; hits: Clap2SoundHit[] } |
  { status: 'unavailable'; reason: 'invalid-input' | 'generation' | 'encoder' | 'index' | 'deadline' | 'aborted' };

type Search = (binding: Clap2SearchBinding, query: AcousticVector, k: number, exclude: ReadonlySet<string>, timeoutMs: number, signal?: AbortSignal) => Promise<Clap2SoundHit[] | null>;

// Single-use read-only worker. No main-thread native SQLite search and no
// persistent warm copy of the 700 MB generation. No legacy search is aborted.
export const queryClap2Knn: Search = (binding, query, k, exclude, timeoutMs, signal) => {
  if (!binding.activationToken || binding.generation !== CLAP2_GENERATION || identityCosine(query, query, CLAP2_GENERATION) === null ||
      !Number.isSafeInteger(k) || k < 1 || k > 262 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || signal?.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    let worker: Worker;
    try { worker = new Worker(new URL('./library-db/vector-worker.mjs', import.meta.url), { execArgv: [] }); }
    catch { resolve(null); return; }
    let done = false;
    const finish = (hits: Clap2SoundHit[] | null) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      void worker.terminate(); resolve(hits);
    };
    const abort = () => finish(null);
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('error', abort); worker.once('exit', abort);
    worker.once('message', message => {
      if (message?.id !== 1 || message?.generation !== CLAP2_GENERATION || !Array.isArray(message.hits) || message.error) finish(null);
      else finish(message.hits);
    });
    try { worker.postMessage({ id: 1, path: binding.path, table: 'clap2_identity_vectors', generation: binding.generation, activationToken: binding.activationToken,
      k, seed: null, vector: Array.from(query.values), excludeIds: [...exclude] }); }
    catch { finish(null); }
  });
};

export async function searchClap2Sound(options: {
  encoder: Pick<Clap2EncoderClient, 'text'>;
  binding: () => Clap2SearchBinding | null;
  query: string; k: number; exclude?: ReadonlySet<string>;
  timeoutMs: number; signal?: AbortSignal; search?: Search;
}): Promise<Clap2SoundResult> {
  const fail = (reason: Extract<Clap2SoundResult, {status:'unavailable'}>['reason']): Clap2SoundResult => ({ status: 'unavailable', reason });
  if (!options.query.trim() || !Number.isSafeInteger(options.k) || options.k < 1 || options.k > 262 ||
      !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647) return fail('invalid-input');
  if (options.signal?.aborted) return fail('aborted');
  let initial: Clap2SearchBinding | null;
  try { initial = options.binding(); } catch { return fail('generation'); }
  if (!initial || initial.generation !== CLAP2_GENERATION || !initial.path || !initial.token) return fail('generation');
  const binding = { ...initial }; const exclude = new Set(options.exclude);
  const stillBound = () => {
    try { const b = options.binding(); return b?.path === binding.path && b.token === binding.token && b.generation === binding.generation; }
    catch { return false; }
  };
  const end = performance.now() + options.timeoutMs;
  const remaining = () => Math.max(0, Math.floor(end - performance.now()));
  const abort = new AbortController();
  let cancellation: 'deadline' | 'aborted' | null = null;
  let settle: (result: Clap2SoundResult) => void = () => {};
  const cancelled = new Promise<Clap2SoundResult>(resolve => { settle = resolve; });
  const cancel = (reason: 'deadline' | 'aborted') => { cancellation ??= reason; abort.abort(); settle(fail(cancellation)); };
  const onAbort = () => cancel('aborted');
  const timer = setTimeout(() => cancel('deadline'), options.timeoutMs);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  async function execute(): Promise<Clap2SoundResult> {
    let encoded: Awaited<ReturnType<Clap2EncoderClient['text']>>;
    try { encoded = await options.encoder.text([options.query.trim()], remaining(), abort.signal); }
    catch { return fail('encoder'); }
    if (cancellation) return fail(cancellation);
    if (!remaining()) return fail('deadline');
    if (!stillBound()) return fail('generation');
    if (!encoded.ok || encoded.value.length !== 1 || identityCosine(encoded.value[0].vector, encoded.value[0].vector, CLAP2_GENERATION) === null) return fail('encoder');
    let hits: Clap2SoundHit[] | null;
    try { hits = await (options.search ?? queryClap2Knn)(binding, encoded.value[0].vector, options.k, exclude, remaining(), abort.signal); }
    catch { return fail('index'); }
    if (cancellation) return fail(cancellation);
    if (!remaining()) return fail('deadline');
    if (!stillBound()) return fail('generation');
    if (!hits || hits.length > options.k || new Set(hits.map(h => h.id)).size !== hits.length || hits.some(h => !h.id || exclude.has(h.id) || !Number.isFinite(h.similarity) || Math.abs(h.similarity) > 1.00001)) return fail('index');
    return { status: 'available', hits };
  }
  try { return await Promise.race([execute(), cancelled]); }
  finally { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); }
}
