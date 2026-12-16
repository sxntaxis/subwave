// Private process transport for the qualified CLAP2 environment. This is a
// reusable client, not an activation switch. No playback-path resolution,
// source admission, model fallback, or database writes belong here.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CLAP2_GENERATION } from './clap2-generation-store.js';
import { CLAP2_DIM, CLAP2_ROLES, identityCosine, validTemporalRecording,
  type AcousticVector, type TemporalRecording } from './clap2-temporal.js';

type Failure = 'busy' | 'closed' | 'aborted' | 'deadline' | 'worker-unavailable' | 'protocol' | 'encoding-failed' | 'invalid-input';
type Result<T> = { ok: true; value: T } | { ok: false; reason: Failure };
export interface EncodedAudio { identity: AcousticVector; temporal: TemporalRecording }
export interface EncodedText { vector: AcousticVector; rawNorm: number }
export interface Clap2EncoderOptions {
  executable: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  idleMs: number;
}
interface Pending {
  id: string;
  request: object;
  sent: boolean;
  decode: (raw: unknown) => unknown;
  finish: (result: Result<unknown>) => void;
}
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES = 128 * 1024;
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const object = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;

function vector(value: unknown): AcousticVector | null {
  if (!Array.isArray(value) || value.length !== CLAP2_DIM || value.some(x => typeof x !== 'number' || !Number.isFinite(x))) return null;
  const v = { generation: CLAP2_GENERATION, values: Float32Array.from(value) };
  return identityCosine(v, v, CLAP2_GENERATION) === null ? null : v;
}

export function decodeClap2Text(value: unknown, count: number): EncodedText[] | null {
  const r = object(value);
  if (!r || r.generation !== CLAP2_GENERATION || !Array.isArray(r.text_l2) || r.text_l2.length !== count ||
      !Array.isArray(r.text_raw_norm) || r.text_raw_norm.length !== count) return null;
  const result: EncodedText[] = [];
  for (let i = 0; i < count; i++) {
    const v = vector(r.text_l2[i]), rawNorm = r.text_raw_norm[i];
    if (!v || !positive(rawNorm)) return null;
    result.push({ vector: v, rawNorm });
  }
  return result;
}

export function decodeClap2Audio(value: unknown, trackId: string): EncodedAudio | null {
  const r = object(value);
  if (!r || r.generation !== CLAP2_GENERATION) return null;
  const identity = vector(r.identity_l2);
  const [audio, starts, ends, norms, rms] = [r.audio_l2, r.start_frame, r.end_frame, r.audio_raw_norm, r.rms_linear];
  if (!identity || !Array.isArray(audio) || !Array.isArray(starts) || !Array.isArray(ends) ||
      !Array.isArray(norms) || !Array.isArray(rms) || [audio, starts, ends, norms, rms].some(a => a.length !== 5) ||
      typeof r.source_frames !== 'number' || typeof r.sample_rate_hz !== 'number' || typeof r.source_channels !== 'number') return null;
  const windows: TemporalRecording['windows'][number][] = [];
  for (let i = 0; i < 5; i++) {
    const v = vector(audio[i]);
    if (!v || typeof starts[i] !== 'number' || typeof ends[i] !== 'number' || typeof norms[i] !== 'number' || typeof rms[i] !== 'number') return null;
    windows.push({ role: CLAP2_ROLES[i], startFrame: starts[i], endFrame: ends[i], vector: v.values, rawNorm: norms[i], rmsLinear: rms[i] });
  }
  const temporal = { id: trackId, generation: CLAP2_GENERATION, sourceFrames: r.source_frames,
    sampleRateHz: r.sample_rate_hz, sourceChannels: r.source_channels, windows };
  if (!validTemporalRecording(temporal, CLAP2_GENERATION)) return null;
  // Validate the supplied summary without replacing its qualified float32 bytes.
  const mean = new Float32Array(CLAP2_DIM);
  for (let i = 0; i < mean.length; i++) mean[i] = (windows[1].vector[i] + windows[2].vector[i] + windows[3].vector[i]) / 3;
  const length = Math.hypot(...mean);
  if (!(length > 0)) return null;
  for (let i = 0; i < mean.length; i++) mean[i] /= length;
  const cos = identityCosine(identity, { generation: CLAP2_GENERATION, values: mean }, CLAP2_GENERATION);
  return cos !== null && cos >= 1 - 1e-6 ? { identity, temporal } : null;
}

/** One process, one in-flight call. Timeout includes cold startup/weight load.
 * Busy calls return immediately; scheduling/priority remains caller-owned.
 * Killing an abandoned request prevents a late response from crossing calls.
 * No stderr/prompt/path logging. The worker is never launched until requested. */
export class Clap2EncoderClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending: Pending | null = null;
  private ready = false;
  private stopping = false;
  private closed = false;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private chunks: Buffer[] = [];
  private bytes = 0;
  constructor(private readonly options: Clap2EncoderOptions) {
    if (!options.executable || !Number.isSafeInteger(options.idleMs) || options.idleMs <= 0 || options.idleMs > 2_147_483_647) throw new Error('Invalid CLAP2 process options');
  }
  private clearIdle() { if (this.idle) clearTimeout(this.idle); this.idle = null; }
  private stop(reason: Failure) {
    this.clearIdle();
    this.ready = false;
    this.chunks = []; this.bytes = 0;
    if (this.child && !this.stopping) { this.stopping = true; this.child.kill('SIGKILL'); }
    this.pending?.finish({ ok: false, reason });
  }
  close() { this.closed = true; this.stop('closed'); }
  private armIdle() {
    this.clearIdle();
    if (this.closed || this.stopping || this.pending || !this.child) return;
    this.idle = setTimeout(() => this.stop('worker-unavailable'), this.options.idleMs);
    this.idle.unref();
  }
  private start() {
    const child = spawn(this.options.executable, [...this.options.args], {
      env: { ...this.options.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    this.child = child; this.ready = false; this.stopping = false;
    child.stderr.resume(); // Drain, but never expose raw worker diagnostics.
    child.on('error', () => { if (this.child === child) this.stop('worker-unavailable'); });
    child.stdin.on('error', () => { if (this.child === child) this.stop('worker-unavailable'); });
    child.stdout.on('error', () => { if (this.child === child) this.stop('worker-unavailable'); });
    child.on('close', () => {
      if (this.child !== child) return;
      this.child = null; this.stopping = false; this.stop('worker-unavailable');
    });
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child || this.stopping) return;
      let pos = 0;
      while (pos < chunk.length && !this.stopping) {
        const nl = chunk.indexOf(10, pos);
        const end = nl < 0 ? chunk.length : nl;
        const piece = chunk.subarray(pos, end);
        this.bytes += piece.length;
        if (this.bytes > MAX_REPLY_BYTES) { this.stop('protocol'); return; }
        this.chunks.push(piece);
        if (nl < 0) return;
        const line = Buffer.concat(this.chunks, this.bytes).toString('utf8');
        this.chunks = []; this.bytes = 0; pos = nl + 1;
        try { this.receive(JSON.parse(line)); } catch { this.stop('protocol'); }
      }
    });
  }
  private send() {
    const p = this.pending;
    if (!this.ready || !this.child || !p || p.sent || this.stopping) return;
    p.sent = true;
    this.child.stdin.write(JSON.stringify({ ...p.request, id: p.id, generation: CLAP2_GENERATION }) + '\n');
  }
  private receive(raw: unknown) {
    const r = object(raw);
    if (!r) { this.stop('protocol'); return; }
    if (!this.ready) {
      if (r.ready !== true || r.generation !== CLAP2_GENERATION || r.dimension !== CLAP2_DIM || r.model_loaded !== false) { this.stop('protocol'); return; }
      this.ready = true; this.send(); return;
    }
    const p = this.pending;
    if (!p || !p.sent || r.id !== p.id || typeof r.ok !== 'boolean') { this.stop('protocol'); return; }
    if (!r.ok) { this.stop('encoding-failed'); return; }
    if (r.generation !== CLAP2_GENERATION) { this.stop('protocol'); return; }
    const value = p.decode(r);
    if (value === null) { this.stop('protocol'); return; }
    p.finish({ ok: true, value }); this.armIdle();
  }
  private request<T>(request: object, decode: (raw: unknown) => T | null, deadlineMs: number, signal?: AbortSignal): Promise<Result<T>> {
    if (this.closed) return Promise.resolve({ ok: false, reason: 'closed' });
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'aborted' });
    if (this.pending || this.stopping) return Promise.resolve({ ok: false, reason: 'busy' });
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > 2_147_483_647 || Buffer.byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES - 256) return Promise.resolve({ ok: false, reason: 'invalid-input' });
    this.clearIdle();
    return new Promise(resolve => {
      const abort = () => this.stop('aborted');
      const timer = setTimeout(() => this.stop('deadline'), deadlineMs);
      const finish = (result: Result<unknown>) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        this.pending = null; resolve(result.ok ? { ok: true, value: result.value as T } : result);
      };
      this.pending = { id: randomUUID(), request, sent: false, decode, finish };
      signal?.addEventListener('abort', abort, { once: true });
      try { if (!this.child) this.start(); else this.send(); }
      catch { this.stop('worker-unavailable'); }
    });
  }
  async text(texts: readonly string[], deadlineMs: number, signal?: AbortSignal): Promise<Result<EncodedText[]>> {
    if (texts.length < 1 || texts.length > 64 || texts.some(t => typeof t !== 'string' || !t.trim())) return { ok: false, reason: 'invalid-input' };
    const batch = [...texts];
    return this.request({ op: 'clap2.text', texts: batch }, raw => decodeClap2Text(raw, batch.length), deadlineMs, signal);
  }
  // Parent must already prove a complete original transfer and bind its
  // recording identity. The path is private staging, never a Navidrome path.
  async audio(trackId: string, admitted: { path: string; expectedBytes: number; complete: true }, deadlineMs: number, signal?: AbortSignal): Promise<Result<EncodedAudio>> {
    if (!trackId || !admitted.path || admitted.complete !== true || !Number.isSafeInteger(admitted.expectedBytes) || admitted.expectedBytes <= 0) return { ok: false, reason: 'invalid-input' };
    return this.request({ op: 'clap2.audio', path: admitted.path, expectedBytes: admitted.expectedBytes, complete: true }, raw => decodeClap2Audio(raw, trackId), deadlineMs, signal);
  }
}
