// Incremental persistence for an explicitly activated CLAP2 generation.
// The media authority supplies ORIGINAL-source fingerprints, never the temp
// download's inode. No filesystem discovery, activation or inference here.
import { invalidateAcousticDerivations } from './clap2-derived-evidence.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { CLAP2_GENERATION, assertClap2Header } from './clap2-generation-store.js';
import { CLAP2_DIM, identityCosine, validTemporalRecording } from './clap2-temporal.js';
import type { EncodedAudio } from './clap2-encoder-client.js';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';

export interface OriginalSource {
  library: string;
  deviceId: string;
  fileId: string;
  sizeBytes: string;
  mtimeNs: string;
}
export interface Clap2WriteTicket {
  readonly id: string;
  readonly activationToken: string;
  readonly source: Readonly<OriginalSource>;
}
const tableExists = (db: Database.Database, name: string) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
function validSource(s: OriginalSource): boolean {
  return typeof s.library === 'string' && !!s.library.trim() &&
    [s.deviceId,s.fileId,s.sizeBytes,s.mtimeNs].every(v=>typeof v==='string' && /^(0|[1-9]\d*)$/.test(v)) && s.sizeBytes !== '0';
}
function sameSource(a: OriginalSource,b: OriginalSource): boolean {
  return a.library===b.library && a.deviceId===b.deviceId && a.fileId===b.fileId && a.sizeBytes===b.sizeBytes && a.mtimeNs===b.mtimeNs;
}
function assertHeader(db: Database.Database) {
  assertClap2Header(db.prepare('SELECT generation_id,manifest_json,provenance_json FROM clap2_generation WHERE singleton=1').get() as Parameters<typeof assertClap2Header>[0]);
}
function currentSource(db: Database.Database,id: string): OriginalSource | undefined {
  return db.prepare('SELECT library,source_device_id deviceId,source_file_id fileId,source_size_bytes sizeBytes,source_mtime_ns mtimeNs FROM clap2_recordings WHERE id=?').get(id) as OriginalSource | undefined;
}
function remove(db: Database.Database,id: string): boolean {
  db.prepare('DELETE FROM clap2_identity_vectors WHERE id=?').run(id);
  db.prepare('DELETE FROM clap2_windows WHERE id=?').run(id);
  if(tableExists(db,'clap2_incremental_admission')) db.prepare('DELETE FROM clap2_incremental_admission WHERE id=?').run(id);
  return db.prepare('DELETE FROM clap2_recordings WHERE id=?').run(id).changes>0;
}
function rotate(db: Database.Database, token: string): string {
  const next=randomUUID();
  if(db.prepare('UPDATE clap2_activation SET activation_token=? WHERE singleton=1 AND generation_id=? AND activation_token=?').run(next,CLAP2_GENERATION,token).changes!==1) throw new Error('Acoustic generation changed');
  return next;
}
function buffer(v: Float32Array): Buffer {
  const b=Buffer.alloc(CLAP2_DIM*4);
  for(let i=0;i<CLAP2_DIM;i++)b.writeFloatLE(v[i],i*4);
  return b;
}
function validAudio(id: string,a: EncodedAudio): boolean {
  if(a.temporal.id!==id || !validTemporalRecording(a.temporal,CLAP2_GENERATION) || identityCosine(a.identity,a.identity,CLAP2_GENERATION)===null)return false;
  const mean=new Float32Array(CLAP2_DIM);
  for(let i=0;i<mean.length;i++)mean[i]=(a.temporal.windows[1].vector[i]+a.temporal.windows[2].vector[i]+a.temporal.windows[3].vector[i])/3;
  const norm=Math.hypot(...mean);if(!(norm>0))return false;
  for(let i=0;i<mean.length;i++)mean[i]/=norm;
  const cos=identityCosine(a.identity,{generation:CLAP2_GENERATION,values:mean},CLAP2_GENERATION);
  return cos!==null&&cos>=1-1e-6;
}

// Called only after an authoritative current source observation. If it proves
// a change, withdraw old evidence before any expensive work; a failed encode
// cannot leave the known-stale vector searchable. Missing observations do not
// count as change. IMMEDIATE serializes writers across controller/tagger DBs.
export function beginClap2Write(db: Database.Database,id: string,source: OriginalSource): Clap2WriteTicket | null {
  if(!id||!validSource(source))return null;
  const admitted=Object.freeze({...source});
  return db.transaction(()=>{
    const active=acousticGeneration(db);
    if(active.kind!=='clap2'||!active.token||!db.prepare('SELECT 1 FROM tracks WHERE id=?').get(id))return null;
    assertHeader(db);
    const old=currentSource(db,id);
    let token=active.token as string;
    if(old&&!sameSource(old,admitted)) {
      remove(db,id);
      // A confirmed source change also invalidates the old rollback vector.
      invalidateAcousticDerivations(db,id);
      db.prepare('DELETE FROM track_audio_vectors WHERE id=?').run(id);
      token=rotate(db,token);
    }
    return Object.freeze({id,activationToken:token,source:admitted});
  }).immediate();
}

// A job that observed a changed original may withdraw its own stale evidence
// even without successful inference. Never let a superseded ticket invalidate
// a newer writer's recording or rotate its activation token.
export function invalidateClap2Write(db: Database.Database,ticket: Clap2WriteTicket,observed: OriginalSource): boolean {
  if(!validSource(observed)||sameSource(ticket.source,observed))return false;
  return db.transaction(()=>{
    const active=acousticGeneration(db);
    if(active.kind!=='clap2'||active.token!==ticket.activationToken)return false;
    const old=currentSource(db,ticket.id);
    if(!old||!sameSource(old,ticket.source))return false;
    assertHeader(db);
    remove(db,ticket.id);
    db.prepare('DELETE FROM track_audio_vectors WHERE id=?').run(ticket.id);
    invalidateAcousticDerivations(db,ticket.id);
    rotate(db,ticket.activationToken);
    return true;
  }).immediate();
}

// Caller must re-observe original source identity after encoding; this function
// rejects changes, prunes, competing writes and cutovers. Every row + all five
// windows + vec0 identity + admission stamp publish atomically. Never write
// a partially encoded record or downgrade to the legacy index.
export function commitClap2Write(db: Database.Database,ticket: Clap2WriteTicket,audio: EncodedAudio,observed: OriginalSource): boolean {
  if(!validSource(ticket.source)||!validSource(observed))return false;
  return db.transaction(()=>{
    const active=acousticGeneration(db);
    if(active.kind!=='clap2'||active.token!==ticket.activationToken||!db.prepare('SELECT 1 FROM tracks WHERE id=?').get(ticket.id))return false;
    assertHeader(db);
    const old=currentSource(db,ticket.id);
    if(old&&!sameSource(old,ticket.source))return false;
    if(!sameSource(ticket.source,observed)) {
      if(old) {
        remove(db,ticket.id);
        db.prepare('DELETE FROM track_audio_vectors WHERE id=?').run(ticket.id);
        invalidateAcousticDerivations(db,ticket.id);
        rotate(db,ticket.activationToken);
      }
      return false;
    }
    if(!validAudio(ticket.id,audio))return false;
    db.exec(`CREATE TABLE IF NOT EXISTS clap2_incremental_admission(id TEXT PRIMARY KEY, admitted_at TEXT NOT NULL, proof TEXT NOT NULL CHECK(proof='original-stat-observed-before-and-after')) STRICT`);
    remove(db,ticket.id);
    const s=ticket.source,t=audio.temporal,b=buffer(audio.identity.values);
    db.prepare('INSERT INTO clap2_recordings VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(ticket.id,s.library,'complete',null,s.deviceId,s.fileId,s.sizeBytes,s.mtimeNs,t.sourceFrames,t.sampleRateHz,t.sourceChannels,b);
    const w=db.prepare('INSERT INTO clap2_windows VALUES (?,?,?,?,?,?,?)');
    t.windows.forEach((v,i)=>w.run(ticket.id,i,v.startFrame,v.endFrame,v.rawNorm,v.rmsLinear,buffer(v.vector)));
    db.prepare('INSERT INTO clap2_identity_vectors VALUES (?,?)').run(ticket.id,b);
    db.prepare('INSERT INTO clap2_incremental_admission VALUES (?,?,?)').run(ticket.id,new Date().toISOString(),'original-stat-observed-before-and-after');
    invalidateAcousticDerivations(db,ticket.id);
    rotate(db,ticket.activationToken);
    return true;
  }).immediate();
}

// Used inside the existing authoritative complete-catalogue prune transaction.
// Inactive imported data must also lose pruned identities, or a later activation
// could resurrect them. Caller owns track/legacy/text deletions.
export function pruneClap2Evidence(db: Database.Database,ids: readonly string[]): void {
  if(!db.inTransaction)throw new Error('CLAP2 prune requires caller transaction');
  if(!tableExists(db,'clap2_generation'))return;
  assertHeader(db);
  const active=acousticGeneration(db);
  if(active.kind==='unavailable')throw new Error('Invalid acoustic activation');
  const revisions=tableExists(db,'clap2_source_revisions')?db.prepare('DELETE FROM clap2_source_revisions WHERE id=?'):null;
  for(const id of ids){remove(db,id);revisions?.run(id);}
  // Even a track not yet encoded may have an in-flight ticket.
  if(ids.length&&active.kind==='clap2') {
    for(const id of ids)invalidateAcousticDerivations(db,id);
    rotate(db,active.token as string);
  }
}
