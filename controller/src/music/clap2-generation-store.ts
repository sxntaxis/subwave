// Read interface for an explicitly supplied inactive generation database. This
// does not select an active model, mount media, or grant picker eligibility.
import { CLAP2_DIM, CLAP2_ROLES, identityCosine, validTemporalRecording,
  type AcousticVector, type AcousticWindow, type TemporalRecording } from './clap2-temporal.js';

export const CLAP2_GENERATION = 'clap2-medium:8e299e83c08a291711490105e82a345abadb5cdb:atlas-cpu-medium-5w-v1';
interface ReadDb {
  prepare(sql: string): { get(...params: string[]): unknown; all(...params: string[]): unknown[] };
}
export interface StoredRecording {
  id: string; library: string; historical_state: string;
  source_device_id: string; source_file_id: string; source_size_bytes: string; source_mtime_ns: string;
  source_frames: number; sample_rate_hz: number; source_channels: number; identity_f32le: unknown;
}
export interface StoredWindow {
  ordinal: number; start_frame: number; end_frame: number;
  raw_norm: number; rms_linear: number; vector_f32le: unknown;
}
export type StagedAcousticEvidence = {
  status: 'available'; identity: AcousticVector; temporal: TemporalRecording;
  historicalSource: { library: string; deviceId: string; fileId: string; sizeBytes: string; mtimeNs: string };
} | { status: 'unknown' | 'historical-unavailable' | 'invalid' };

function decode(blob: unknown): Float32Array | null {
  if (!(blob instanceof Uint8Array) || blob.byteLength !== CLAP2_DIM * 4) return null;
  const d = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const v = new Float32Array(CLAP2_DIM);
  for (let i = 0; i < v.length; i++) v[i] = d.getFloat32(i * 4, true);
  return v;
}

export function assertClap2Header(h: { generation_id: string; manifest_json: string; provenance_json: string } | undefined): void {
  if (!h || h.generation_id !== CLAP2_GENERATION) throw new Error('Unexpected CLAP2 generation');
  const model = JSON.parse(h.manifest_json)?.model;
  const p = JSON.parse(h.provenance_json);
  if (model?.repo !== 'laion/clap2-medium-audioxl-s1B' || model?.revision !== '8e299e83c08a291711490105e82a345abadb5cdb' ||
      model?.checkpoint_sha256 !== '126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225' ||
      model?.dimension !== CLAP2_DIM || model?.dtype !== 'float32' || p?.layout_version !== 1 ||
      p?.vector_encoding !== 'float32-little-endian' || p?.status !== 'inactive-staging-only') throw new Error('Incompatible CLAP2 staging contract');
}

export class StagedClap2Reader {
  private readonly recordings;
  private readonly windows;
  constructor(db: ReadDb, layout: 'staging' | 'library' = 'staging') {
    const prefix = layout === 'library' ? 'clap2_' : '';
    const h = db.prepare(`SELECT generation_id, manifest_json, provenance_json FROM ${prefix}generation WHERE singleton=1`).get() as
      { generation_id: string; manifest_json: string; provenance_json: string } | undefined;
    assertClap2Header(h);
    this.recordings = db.prepare(`SELECT * FROM ${prefix}recordings WHERE id=?`);
    this.windows = db.prepare(`SELECT * FROM ${prefix}windows WHERE id=? ORDER BY ordinal`);
  }
  read(id: string): StagedAcousticEvidence {
    const r = this.recordings.get(id) as StoredRecording | undefined;
    return decodeStoredClap2Evidence(id, r, r ? this.windows.all(id) as StoredWindow[] : []);
  }
}

// Shared decoder for the SQLite reader and the read-only worker transport.
export function decodeStoredClap2Evidence(id: string, r: StoredRecording | undefined,
  rows: readonly StoredWindow[]): StagedAcousticEvidence {
  if (!r) return { status: 'unknown' };
  if (r.id !== id) return { status: 'invalid' };
  if (r.historical_state === 'unreadable') return { status: rows.length === 0 && r.identity_f32le === null ? 'historical-unavailable' : 'invalid' };
  if (r.historical_state !== 'complete' || rows.length !== 5 || !r.library ||
      ![r.source_device_id, r.source_file_id, r.source_size_bytes, r.source_mtime_ns].every(v => typeof v === 'string' && /^\d+$/.test(v))) return { status: 'invalid' };
  const values = decode(r.identity_f32le);
  if (!values) return { status: 'invalid' };
  const identity = { generation: CLAP2_GENERATION, values };
  if (identityCosine(identity, identity, CLAP2_GENERATION) === null) return { status: 'invalid' };
  const windows: AcousticWindow[] = [];
  for (let i = 0; i < rows.length; i++) {
    const w = rows[i]; const vector = decode(w.vector_f32le);
    if (w.ordinal !== i || !vector) return { status: 'invalid' };
    windows.push({ role: CLAP2_ROLES[i], startFrame: w.start_frame, endFrame: w.end_frame, vector, rawNorm: w.raw_norm, rmsLinear: w.rms_linear });
  }
  const temporal = { id, generation: CLAP2_GENERATION, sourceFrames: r.source_frames,
    sampleRateHz: r.sample_rate_hz, sourceChannels: r.source_channels, windows };
  if (!validTemporalRecording(temporal, CLAP2_GENERATION)) return { status: 'invalid' };
  return { status: 'available', identity, temporal, historicalSource: { library: r.library,
    deviceId: r.source_device_id, fileId: r.source_file_id, sizeBytes: r.source_size_bytes, mtimeNs: r.source_mtime_ns } };
}
