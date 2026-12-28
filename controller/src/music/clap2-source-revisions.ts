// A Navidrome scan revision is a change signal, not a physical fingerprint.
// Only changed/newly unbound IDs need original-file observations. No filesystem
// walk or re-inference of the owner-attested initial catalogue.
import type Database from 'better-sqlite3';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';
import type { SourceObservation } from './clap2-original-source.js';
import type { Clap2WriteTicket } from './clap2-generation-write.js';

export interface SourceRevision { id: string; revision: string }
export function readSourceRevisions(source: Database.Database): SourceRevision[] {
  // Read one consistent SQL statement. Schema incompatibility is an error;
  // do not silently establish a baseline from a different field or API path.
  const rows = source.prepare(`SELECT m.id, l.path root, m.path path, CAST(m.library_id AS TEXT) libraryId,
    CAST(m.updated_at AS TEXT) updatedAt, CAST(m.size AS TEXT) size
    FROM media_file m JOIN library l ON l.id=m.library_id WHERE m.missing=0 ORDER BY m.id`).all() as
    {id:string;root:string;path:string;libraryId:string;updatedAt:string;size:string}[];
  return rows.map(r=>{
    if (![r.id,r.root,r.path,r.libraryId,r.updatedAt,r.size].every(v=>typeof v==='string'&&v.length>0)) throw new Error('Invalid Navidrome source revision');
    return {id:r.id,revision:JSON.stringify([r.libraryId,r.root,r.path,r.updatedAt,r.size])};
  });
}
function revisionMap(rows: readonly SourceRevision[]): Map<string,string> {
  const result=new Map<string,string>();
  for(const r of rows) {
    if(!r.id||!r.revision||result.has(r.id))throw new Error('Invalid or duplicate source revision');
    result.set(r.id,r.revision);
  }
  return result;
}
// Must be called inside initial activation, while source scan and library
// writers are quiescent. Baseline is a metadata checkpoint under owner
// attestation, never a new physical freshness claim.
export function initializeSourceRevisions(db:Database.Database, rows:readonly SourceRevision[]):void {
  if(!db.inTransaction)throw new Error('Source baseline requires activation transaction');
  const revisions=revisionMap(rows);
  const ids=db.prepare('SELECT id FROM tracks ORDER BY id').all() as {id:string}[];
  if(!ids.length||ids.some(r=>!revisions.has(r.id)))throw new Error('Source revision baseline does not cover imported mirror');
  db.exec('CREATE TABLE clap2_source_revisions(id TEXT PRIMARY KEY, revision TEXT NOT NULL) STRICT');
  const put=db.prepare('INSERT INTO clap2_source_revisions VALUES (?,?)');
  for(const {id} of ids)put.run(id,revisions.get(id));
}

interface ReconcileDependencies {
  observe(id:string):Promise<SourceObservation|null>;
  admit(id:string,observation:SourceObservation):Clap2WriteTicket|null;
}
// Called at the existing analysis-pass boundary, before the inference cap is
// applied. A revision is acknowledged only after a successful targeted source
// observation and admission, or if the ID has no acoustic recording yet. The
// existing missing-ID backfill retries invalidated rows even after a crash.
export async function reconcileSourceRevisions(db:Database.Database,rows:readonly SourceRevision[],deps:ReconcileDependencies) {
  if(acousticGeneration(db).kind!=='clap2')throw new Error('CLAP2 source reconciliation requires active generation');
  const revisions=revisionMap(rows);
  const ids=db.prepare(`SELECT t.id,s.revision,r.id AS recording FROM tracks t
    LEFT JOIN clap2_source_revisions s ON s.id=t.id LEFT JOIN clap2_recordings r ON r.id=t.id ORDER BY t.id`).all() as
    {id:string;revision:string|null;recording:string|null}[];
  const report={unchanged:0,observed:0,newlyBound:0,deferred:0,missingFromSource:0};
  // Compare-and-set protects against an intervening baseline update. Admission
  // is the existing generation-fenced write transaction; no async DB transaction.
  const ack=db.transaction((id:string,previous:string|null,next:string,token:string)=>{
    if(acousticGeneration(db).token!==token||!db.prepare('SELECT 1 FROM tracks WHERE id=?').get(id))return false;
    const old=db.prepare('SELECT revision FROM clap2_source_revisions WHERE id=?').get(id) as {revision:string}|undefined;
    if((old?.revision??null)!==previous)return false;
    db.prepare('INSERT INTO clap2_source_revisions VALUES (?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision').run(id,next);
    return true;
  });
  for(const row of ids) {
    const revision=revisions.get(row.id);
    if(revision===undefined){report.missingFromSource++;continue;} // only authoritative prune removes tracks
    if(revision===row.revision){report.unchanged++;continue;}
    const active=acousticGeneration(db);
    if(active.kind!=='clap2'||!active.token)throw new Error('Acoustic generation changed during source reconciliation');
    if(!row.recording&&!row.revision) {
      if(ack.immediate(row.id,null,revision,active.token))report.newlyBound++;
      else report.deferred++;
      continue;
    }
    const observation=await deps.observe(row.id);
    if(!observation||acousticGeneration(db).token!==active.token){report.deferred++;continue;}
    const ticket=deps.admit(row.id,observation);
    if(ticket&&ack.immediate(row.id,row.revision,revision,ticket.activationToken))report.observed++;
    else report.deferred++;
  }
  return report;
}
