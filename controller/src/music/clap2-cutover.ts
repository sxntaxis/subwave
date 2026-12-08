// Offline, explicit generation transition. No HTTP endpoint or automatic startup
// activation. The deployment operator must first quiesce ALL library writers and
// readers, verify the encoder/source adapter, and take a consistent backup.
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { CLAP2_GENERATION, assertClap2Header } from './clap2-generation-store.js';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';
import { initializeSourceRevisions, type SourceRevision } from './clap2-source-revisions.js';
import { clearAcousticDerivations } from './clap2-derived-evidence.js';

export interface ImportedCounts { complete: number; unavailable: number; windows: number }
const count = (db: Database.Database, sql: string) => (db.prepare(sql).get() as {n:number}).n;
const exists = (db: Database.Database, name: string) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
const requireOfflineHandle = (db: Database.Database) => {
  if (db.readonly || db.inTransaction) throw new Error('Independent writable maintenance handle required');
};

// Verify the imported cohort against the reviewed stage counts and the current
// controller mirror, not the physical files. Import already validated all vectors.
function assertImported(db: Database.Database, expected: ImportedCounts) {
  const h = db.prepare('SELECT generation_id,manifest_json,provenance_json FROM clap2_generation WHERE singleton=1').get() as Parameters<typeof assertClap2Header>[0];
  assertClap2Header(h);
  if (![expected.complete,expected.unavailable,expected.windows].every(n=>Number.isSafeInteger(n)&&n>=0) || !expected.complete || expected.windows!==expected.complete*5) throw new Error('Invalid reviewed counts');
  const complete=count(db,"SELECT count(*) n FROM clap2_recordings WHERE historical_state='complete'");
  const unavailable=count(db,"SELECT count(*) n FROM clap2_recordings WHERE historical_state='unreadable'");
  const windows=count(db,'SELECT count(*) n FROM clap2_windows');
  if (complete!==expected.complete || unavailable!==expected.unavailable || windows!==expected.windows ||
      count(db,'SELECT count(*) n FROM clap2_recordings')!==complete+unavailable ||
      count(db,'SELECT count(*) n FROM clap2_identity_vectors')!==complete ||
      count(db,'SELECT count(*) n FROM tracks WHERE id NOT IN (SELECT id FROM clap2_recordings)') ||
      count(db,'SELECT count(*) n FROM clap2_recordings WHERE id NOT IN (SELECT id FROM tracks)') ||
      count(db,`SELECT count(*) n FROM clap2_recordings r WHERE (SELECT count(*) FROM clap2_windows w WHERE w.id=r.id)<>CASE WHEN r.historical_state='complete' THEN 5 ELSE 0 END`) ||
      count(db,'SELECT count(*) n FROM clap2_windows WHERE id NOT IN (SELECT id FROM clap2_recordings)')) throw new Error('Imported cohort mismatch');
  // Point reads avoid reliance on virtual-table join planner behavior.
  const get = db.prepare('SELECT embedding FROM clap2_identity_vectors WHERE id=?');
  for (const r of db.prepare('SELECT id,identity_f32le FROM clap2_recordings').iterate() as Iterable<{id:string;identity_f32le:Uint8Array|null}>) {
    const v=get.get(r.id) as {embedding:Uint8Array}|undefined;
    if (r.identity_f32le===null ? v!==undefined : !v || !Buffer.from(v.embedding).equals(Buffer.from(r.identity_f32le))) throw new Error('Imported identity index mismatch');
  }
}

/** Initial activation only. A previously rolled-back import is NOT reusable:
 * legacy analysis may have changed originals while CLAP2 was inactive. */
export function activateImportedClap2(db: Database.Database, expected: ImportedCounts, revisions: readonly SourceRevision[]) {
  requireOfflineHandle(db);
  return db.transaction(()=>{
    if (exists(db,'clap2_activation') || exists(db,'clap2_rollback_meta') || acousticGeneration(db).kind!=='legacy') throw new Error('Initial activation only; existing cutover state');
    const legacy=db.prepare('SELECT model,dim,set_at FROM audio_embedding_meta WHERE pk=1').get() as {model:string;dim:number;set_at:string}|undefined;
    if (!legacy || legacy.dim!==512 || !legacy.model || !legacy.set_at || !count(db,'SELECT count(*) n FROM track_audio_vectors')) throw new Error('Missing legacy rollback index metadata');
    assertImported(db,expected);
    initializeSourceRevisions(db,revisions);
    db.exec(`CREATE TABLE clap2_rollback_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1), model TEXT NOT NULL, dim INTEGER NOT NULL CHECK(dim=512), set_at TEXT NOT NULL) STRICT;
      CREATE TABLE clap2_activation(singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation_id TEXT NOT NULL, activation_token TEXT NOT NULL) STRICT;`);
    db.prepare('INSERT INTO clap2_rollback_meta VALUES(1,?,?,?)').run(legacy.model,legacy.dim,legacy.set_at);
    const removedTextVectors=clearAcousticDerivations(db);
    const token=randomUUID();
    db.prepare('UPDATE audio_embedding_meta SET model=?,dim=640,set_at=?,mood_vocab_hash=NULL WHERE pk=1').run(CLAP2_GENERATION,new Date().toISOString());
    db.prepare('INSERT INTO clap2_activation VALUES(1,?,?)').run(CLAP2_GENERATION,token);
    return {kind:'clap2' as const,token,removedTextVectors,...expected};
  }).immediate();
}

/** Roll back the acoustic model only. Keep R9 settings and all intervening
 * catalogue/history writes; never restore an old whole-library snapshot here.
 * Legacy vectors invalidated by confirmed source changes stay absent. */
export function rollbackClap2(db: Database.Database, expectedToken: string) {
  requireOfflineHandle(db);
  return db.transaction(()=>{
    const active=acousticGeneration(db);
    if(active.kind!=='clap2'||!expectedToken||active.token!==expectedToken)throw new Error('Active token mismatch');
    const legacy=db.prepare('SELECT model,dim,set_at FROM clap2_rollback_meta WHERE singleton=1').get() as {model:string;dim:number;set_at:string}|undefined;
    if(!legacy||legacy.dim!==512||!legacy.model||!legacy.set_at||!exists(db,'track_audio_vectors'))throw new Error('Rollback metadata unavailable');
    const removedTextVectors=clearAcousticDerivations(db);
    const token=randomUUID();
    db.prepare('UPDATE audio_embedding_meta SET model=?,dim=?,set_at=?,mood_vocab_hash=NULL WHERE pk=1').run(legacy.model,legacy.dim,legacy.set_at);
    if(db.prepare('UPDATE clap2_activation SET generation_id=?,activation_token=? WHERE singleton=1 AND activation_token=?').run('legacy',token,expectedToken).changes!==1)throw new Error('Active token mismatch');
    return {kind:'legacy' as const,token,removedTextVectors,legacyVectors:count(db,'SELECT count(*) n FROM track_audio_vectors')};
  }).immediate();
}
