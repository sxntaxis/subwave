// Inactive CLAP2 generation import and retrieval in the existing library DB.
// Activation, live mutation/invalidation and encoder routing are deliberately
// not owned here. The caller must supply a disposable DB for import rehearsal.
import type Database from 'better-sqlite3';
import { CLAP2_GENERATION, StagedClap2Reader } from './clap2-generation-store.js';
import { CLAP2_DIM, endpointCosine, identityCosine, sampledCoverage, orderedMatch, windowAffinities,
  type AcousticVector } from './clap2-temporal.js';
import { queryKnn } from './library-db/knn-query.mjs';

// All identifiers are fixed, not derived from external input. Do not use the
// legacy 512-D table for a new generation or route untagged text queries here.
export const CLAP2_INDEX_TABLE = 'clap2_identity_vectors' as const;
interface StageRow {
  id: string; library: string; historical_state: string; historical_reason: string | null;
  source_device_id: string; source_file_id: string; source_size_bytes: string; source_mtime_ns: string;
  source_frames: number | null; sample_rate_hz: number | null; source_channels: number | null;
  identity_f32le: Buffer | null;
}
interface StageWindow {
  id: string; ordinal: number; start_frame: number; end_frame: number; raw_norm: number; rms_linear: number; vector_f32le: Buffer;
}
const tables = ['clap2_generation', 'clap2_recordings', 'clap2_windows', CLAP2_INDEX_TABLE] as const;

/** Copy one already-qualified inactive stage into an explicit target handle.
 * Source is read-only, has a verified artifact hash at the caller boundary,
 * and is never attached to a writable connection. No media access. */
export function importClap2Generation(target: Database.Database, source: Database.Database) {
  if (target === source || target.name === source.name) throw new Error('Distinct databases required');
  if (!source.readonly) throw new Error('Read-only staging source required');
  if (target.inTransaction || source.inTransaction) throw new Error('Independent transaction required');
  return source.transaction(() => {
    const stage = new StagedClap2Reader(source);
    const header = source.prepare('SELECT generation_id,manifest_json,provenance_json FROM generation WHERE singleton=1').get() as
      { generation_id: string; manifest_json: string; provenance_json: string };
    const mirrorHas = target.prepare('SELECT 1 FROM tracks WHERE id=?');
    const apply = target.transaction(() => {
      const existing = target.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
      if (tables.some(t => existing.get(t))) throw new Error('CLAP2 generation already exists; refuse overwrite');
      target.exec(`CREATE TABLE clap2_generation (singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation_id TEXT NOT NULL,
        manifest_json TEXT NOT NULL, provenance_json TEXT NOT NULL) STRICT;
        CREATE TABLE clap2_recordings (id TEXT PRIMARY KEY, library TEXT NOT NULL, historical_state TEXT NOT NULL,
        historical_reason TEXT, source_device_id TEXT NOT NULL, source_file_id TEXT NOT NULL, source_size_bytes TEXT NOT NULL,
        source_mtime_ns TEXT NOT NULL, source_frames INTEGER, sample_rate_hz INTEGER, source_channels INTEGER, identity_f32le BLOB,
        CHECK ((historical_state='complete' AND source_frames>0 AND sample_rate_hz>0 AND source_channels>0 AND identity_f32le IS NOT NULL AND length(identity_f32le)=2560)
          OR (historical_state='unreadable' AND source_frames IS NULL AND sample_rate_hz IS NULL AND source_channels IS NULL AND identity_f32le IS NULL))) STRICT;
        CREATE TABLE clap2_windows (id TEXT NOT NULL REFERENCES clap2_recordings(id), ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 4),
        start_frame INTEGER NOT NULL CHECK(start_frame>=0), end_frame INTEGER NOT NULL CHECK(end_frame>start_frame),
        raw_norm REAL NOT NULL CHECK(raw_norm>0), rms_linear REAL NOT NULL CHECK(rms_linear>=0), vector_f32le BLOB NOT NULL CHECK(length(vector_f32le)=2560),
        PRIMARY KEY(id,ordinal)) STRICT;
        CREATE VIRTUAL TABLE clap2_identity_vectors USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[640] distance_metric=cosine);`);
      target.prepare('INSERT INTO clap2_generation VALUES (1,?,?,?)').run(header.generation_id,header.manifest_json,header.provenance_json);
      const insR = target.prepare('INSERT INTO clap2_recordings VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
      const insW = target.prepare('INSERT INTO clap2_windows VALUES (?,?,?,?,?,?,?)');
      const insV = target.prepare('INSERT INTO clap2_identity_vectors VALUES (?,?)');
      const rows = source.prepare('SELECT * FROM recordings ORDER BY id');
      const windows = source.prepare('SELECT * FROM windows WHERE id=? ORDER BY ordinal');
      let complete=0, unavailable=0, windowCount=0;
      for (const r of rows.iterate() as Iterable<StageRow>) {
        if (!mirrorHas.get(r.id)) throw new Error('Staged ID absent from target mirror');
        const evidence = stage.read(r.id);
        if (evidence.status !== 'available' && evidence.status !== 'historical-unavailable') throw new Error('Invalid staged recording');
        insR.run(r.id,r.library,r.historical_state,r.historical_reason,r.source_device_id,r.source_file_id,r.source_size_bytes,
          r.source_mtime_ns,r.source_frames,r.sample_rate_hz,r.source_channels,r.identity_f32le);
        if (evidence.status === 'available') {
          insV.run(r.id,r.identity_f32le);
          for (const w of windows.all(r.id) as StageWindow[]) {
            insW.run(w.id,w.ordinal,w.start_frame,w.end_frame,w.raw_norm,w.rms_linear,w.vector_f32le);windowCount++;
          }
          complete++;
        } else unavailable++;
      }
      const n = (sql: string) => (target.prepare(sql).get() as {n:number}).n;
      if (windowCount !== complete*5 || n('SELECT count(*) n FROM clap2_identity_vectors') !== complete ||
        n('SELECT count(*) n FROM clap2_windows') !== windowCount || n('SELECT count(*) n FROM clap2_recordings') !== complete+unavailable) throw new Error('CLAP2 import count mismatch');
      return { generation:CLAP2_GENERATION,complete,unavailable,windows:windowCount };
    });
    // One source snapshot; transaction rollback on any validation/import failure.
    return apply();
  })();
}

export class Clap2LibraryIndex {
  private readonly reader: StagedClap2Reader;
  constructor(private readonly db: Database.Database) {
    this.reader = new StagedClap2Reader(db, 'library');
  }
  read(id: string) { return this.reader.read(id); }
  // Eligibility and exclusions remain caller-owned. Global search is discovery,
  // never authorization to queue. No unversioned query vectors are accepted.
  search(query: AcousticVector, k: number, excluded: ReadonlySet<string> = new Set(), seed: string | null = null) {
    if (!Number.isSafeInteger(k) || k <= 0 || k > 262 || identityCosine(query,query,CLAP2_GENERATION) === null) return [];
    const buf=Buffer.alloc(CLAP2_DIM*4);
    for(let i=0;i<CLAP2_DIM;i++) buf.writeFloatLE(query.values[i],i*4);
    return queryKnn(this.db,buf,k,seed,CLAP2_INDEX_TABLE,excluded);
  }
  similar(id: string,k: number,excluded: ReadonlySet<string> = new Set()) {
    const r=this.read(id);return r.status==='available'?this.search(r.identity,k,excluded,id):[];
  }
  // Exact bounded cohort evidence, not a global search or a ranking mandate.
  // Retain caller order and explicit missing results; no broadening of scope.
  compare(outgoingId: string, candidateIds: readonly string[], query?: AcousticVector, nextQuery?: AcousticVector) {
    if(candidateIds.length>262 || new Set(candidateIds).size!==candidateIds.length || candidateIds.some(id=>!id)) throw new Error('Invalid acoustic cohort');
    const outgoing=this.read(outgoingId);
    return candidateIds.map(id=>{
      const r=this.read(id);
      if(r.status!=='available') return {id,status:r.status,identity:null,endpoint:null,affinities:null,coverage:null,ordered:null};
      return {id,status:r.status,
        identity:outgoing.status==='available'?identityCosine(outgoing.identity,r.identity,CLAP2_GENERATION):null,
        endpoint:outgoing.status==='available'?endpointCosine(outgoing.temporal,r.temporal,CLAP2_GENERATION):null,
        affinities:query?windowAffinities(r.temporal,query,CLAP2_GENERATION):null,
        coverage:query?sampledCoverage(r.temporal,query,CLAP2_GENERATION):null,
        ordered:query&&nextQuery?orderedMatch(r.temporal,query,nextQuery,CLAP2_GENERATION):null};
    });
  }
}
