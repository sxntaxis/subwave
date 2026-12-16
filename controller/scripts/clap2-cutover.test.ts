import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { activateImportedClap2, rollbackClap2 } from '../src/music/clap2-cutover.js';
import { readSourceRevisions, reconcileSourceRevisions } from '../src/music/clap2-source-revisions.js';
import { beginClap2Write } from '../src/music/clap2-generation-write.js';
import { acousticGeneration } from '../src/music/library-db/acoustic-generation.mjs';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
const expected={complete:1,unavailable:1,windows:5};
const revisions=[{id:"a",revision:"a-v1"},{id:"b",revision:"b-v1"}];
function fixture(fn:(db:Database.Database)=>void) {
  const db=new Database(':memory:');
  db.exec(`CREATE TABLE tracks(id TEXT PRIMARY KEY,audio_moods TEXT,audio_mood_scores_json TEXT,map_x REAL,map_y REAL,text_vector_dirty INTEGER DEFAULT 0,energy TEXT,moods TEXT);
    CREATE TABLE audio_embedding_meta(pk INTEGER PRIMARY KEY,model TEXT,dim INTEGER,set_at TEXT,mood_vocab_hash TEXT);
    CREATE TABLE map_projection_meta(pk INTEGER PRIMARY KEY,algo TEXT,space TEXT,count INTEGER,set_at TEXT);
    CREATE TABLE track_audio_vectors(id TEXT PRIMARY KEY,embedding BLOB);CREATE TABLE track_vectors(id TEXT PRIMARY KEY,embedding BLOB);
    CREATE TABLE clap2_identity_vectors(id TEXT PRIMARY KEY,embedding BLOB);
    CREATE TABLE clap2_generation(singleton INTEGER PRIMARY KEY,generation_id TEXT,manifest_json TEXT,provenance_json TEXT);
    CREATE TABLE clap2_recordings(id TEXT PRIMARY KEY,historical_state TEXT,identity_f32le BLOB,library TEXT,source_device_id TEXT,source_file_id TEXT,source_size_bytes TEXT,source_mtime_ns TEXT);
    CREATE TABLE clap2_windows(id TEXT,ordinal INTEGER,PRIMARY KEY(id,ordinal));
    INSERT INTO tracks VALUES('a','["old"]','{}',.5,.5,0,'high','["editorial"]'),('b',NULL,NULL,NULL,NULL,0,'low','["editorial"]');
    INSERT INTO audio_embedding_meta VALUES(1,'laion-clap',512,'old-date','old-hash');
    INSERT INTO map_projection_meta VALUES(1,'umap','audio',1,'old-date');
    INSERT INTO track_audio_vectors VALUES('a',zeroblob(2048));
    INSERT INTO track_vectors VALUES('a',zeroblob(3072)),('b',zeroblob(3072));
    INSERT INTO clap2_recordings VALUES('a','complete',zeroblob(2560),'Radar','1','2','3','4'),('b','unreadable',NULL,'Radar','1','5','3','4');
    INSERT INTO clap2_identity_vectors VALUES('a',zeroblob(2560));
    INSERT INTO clap2_windows VALUES('a',0),('a',1),('a',2),('a',3),('a',4);`);
  db.prepare('INSERT INTO clap2_generation VALUES(1,?,?,?)').run(CLAP2_GENERATION,JSON.stringify({model:{repo:'laion/clap2-medium-audioxl-s1B',revision:'8e299e83c08a291711490105e82a345abadb5cdb',checkpoint_sha256:'126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',dimension:640,dtype:'float32'}}),JSON.stringify({layout_version:1,vector_encoding:'float32-little-endian',status:'inactive-staging-only'}));
  try{fn(db);}finally{db.close();}
}
const n=(db:Database.Database,table:string)=>(db.prepare(`SELECT count(*) n FROM ${table}`).get() as {n:number}).n;
test('activation selects exactly CLAP2, clears stale derivations, and preserves unrelated metadata and vectors',()=>fixture(db=>{
  const before=acousticGeneration(db);assert.equal(before.kind,'legacy');
  const result=activateImportedClap2(db,expected,revisions);assert.equal(result.removedTextVectors,1);
  assert.equal(acousticGeneration(db).kind,'clap2');assert.equal(acousticGeneration(db).token,result.token);
  assert.equal(n(db,'clap2_source_revisions'),2);assert.equal(n(db,'track_audio_vectors'),1);assert.equal(n(db,'clap2_windows'),5);assert.equal(n(db,'track_vectors'),1);
  assert.ok(db.prepare("SELECT id FROM track_vectors WHERE id='b'").get());
  assert.deepEqual({...db.prepare("SELECT audio_moods,map_x,energy,moods FROM tracks WHERE id='a'").get() as object},{audio_moods:null,map_x:null,energy:'high',moods:'["editorial"]'});
  assert.equal(n(db,'map_projection_meta'),0);
  assert.deepEqual({...db.prepare('SELECT model,dim,mood_vocab_hash FROM audio_embedding_meta').get() as object},{model:CLAP2_GENERATION,dim:640,mood_vocab_hash:null});
  assert.throws(()=>activateImportedClap2(db,expected,revisions),/Initial activation/);
}));
test('rollback fences late jobs, clears CLAP2 derivations without restoring removed legacy data, and refuses stale reactivation',()=>fixture(db=>{
  const a=activateImportedClap2(db,expected,revisions);
  db.exec(`DELETE FROM track_audio_vectors; UPDATE tracks SET audio_moods='["new"]',map_x=.8 WHERE id='a'; INSERT INTO track_vectors VALUES('a',zeroblob(3072)); INSERT INTO tracks(id,energy) VALUES('new','medium');`);
  assert.throws(()=>rollbackClap2(db,'wrong'),/token/);
  const b=rollbackClap2(db,a.token);assert.notEqual(b.token,a.token);assert.notEqual(b.token,'legacy');
  assert.equal(acousticGeneration(db).kind,'legacy');assert.equal(acousticGeneration(db).token,b.token);
  assert.equal(n(db,'track_audio_vectors'),0);assert.equal(n(db,'track_vectors'),1);assert.equal(n(db,'tracks'),3);assert.equal(n(db,'clap2_windows'),5);
  assert.deepEqual({...db.prepare('SELECT model,dim,set_at,mood_vocab_hash FROM audio_embedding_meta').get() as object},{model:'laion-clap',dim:512,set_at:'old-date',mood_vocab_hash:null});
  assert.throws(()=>activateImportedClap2(db,expected,revisions),/Initial activation/);
  assert.throws(()=>rollbackClap2(db,a.token),/token/);
}));
for(const [label,sql] of [['missing ID',"DELETE FROM tracks WHERE id='b'"],['wrong vector',"UPDATE clap2_identity_vectors SET embedding=x'01'"],['wrong window count',"DELETE FROM clap2_windows WHERE ordinal=0"],['missing legacy metadata','DELETE FROM audio_embedding_meta']] as const)test(`activation refuses ${label} without mutation`,()=>fixture(db=>{
  db.exec(sql);assert.throws(()=>activateImportedClap2(db,expected,revisions));assert.equal(acousticGeneration(db).kind,'legacy');assert.equal(n(db,'track_vectors'),2);assert.equal(n(db,'map_projection_meta'),1);
}));
test('failure after generation table creation rolls back all derivation and marker writes',()=>fixture(db=>{
  db.exec("CREATE TRIGGER reject_meta BEFORE UPDATE ON audio_embedding_meta BEGIN SELECT RAISE(ABORT,'failure'); END;");
  assert.throws(()=>activateImportedClap2(db,expected,revisions),/failure/);assert.equal(acousticGeneration(db).kind,'legacy');assert.equal(n(db,'track_vectors'),2);assert.equal(n(db,'map_projection_meta'),1);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='clap2_rollback_meta'").get(),undefined);
}));
test('failure during rollback leaves the active generation intact',()=>fixture(db=>{
  const a=activateImportedClap2(db,expected,revisions);
  db.exec("CREATE TRIGGER reject_meta BEFORE UPDATE ON audio_embedding_meta BEGIN SELECT RAISE(ABORT,'failure'); END;");
  assert.throws(()=>rollbackClap2(db,a.token),/failure/);assert.equal(acousticGeneration(db).kind,'clap2');assert.equal(acousticGeneration(db).token,a.token);
}));

test('initial activation refuses incomplete or duplicate metadata baseline',()=>fixture(db=>{
  assert.throws(()=>activateImportedClap2(db,expected,revisions.slice(0,1)),/baseline/);
  assert.throws(()=>activateImportedClap2(db,expected,[...revisions,revisions[0]]),/duplicate/);
  assert.equal(acousticGeneration(db).kind,'legacy');
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='clap2_source_revisions'").get(),undefined);
}));

test('read-only revision query detects path, timestamp, size and root changes, excludes missing rows',()=>{
  const source=new Database(':memory:');
  try {
    source.exec(`CREATE TABLE library(id INTEGER PRIMARY KEY,path TEXT); CREATE TABLE media_file(id TEXT PRIMARY KEY,library_id INTEGER,path TEXT,updated_at TEXT,size INTEGER,missing INTEGER);
      INSERT INTO library VALUES(1,'/music'); INSERT INTO media_file VALUES('a',1,'a.flac','t1',100,0),('b',1,'b.flac','t1',100,1);`);
    let rows=readSourceRevisions(source);assert.deepEqual(rows.map(r=>r.id),['a']);
    for(const sql of ["UPDATE media_file SET path='renamed.flac' WHERE id='a'","UPDATE media_file SET updated_at='t2' WHERE id='a'","UPDATE media_file SET size=101 WHERE id='a'","UPDATE library SET path='/new' WHERE id=1"]) {
      source.exec(sql);const next=readSourceRevisions(source);assert.notEqual(next[0].revision,rows[0].revision);rows=next;
    }
    source.exec('UPDATE media_file SET updated_at=NULL WHERE id=\'a\'');assert.throws(()=>readSourceRevisions(source),/Invalid Navidrome/);
  } finally {source.close();}
});

// Use the real incremental writer with ordinary SQLite tables; native vec0
// parity is a separate integration test. Keep the connection open across awaits.
async function revisionFixture(fn:(db:Database.Database)=>Promise<void>) {
  const db=new Database(':memory:');
  db.exec(`CREATE TABLE tracks(id TEXT PRIMARY KEY,audio_moods TEXT,audio_mood_scores_json TEXT,map_x REAL,map_y REAL,text_vector_dirty INTEGER DEFAULT 0);
    CREATE TABLE clap2_generation(singleton INTEGER PRIMARY KEY,generation_id TEXT,manifest_json TEXT,provenance_json TEXT);
    CREATE TABLE clap2_activation(singleton INTEGER PRIMARY KEY,generation_id TEXT,activation_token TEXT);
    CREATE TABLE clap2_recordings(id TEXT PRIMARY KEY,library TEXT,source_device_id TEXT,source_file_id TEXT,source_size_bytes TEXT,source_mtime_ns TEXT);
    CREATE TABLE track_vectors(id TEXT PRIMARY KEY,embedding BLOB);CREATE TABLE clap2_identity_vectors(id TEXT PRIMARY KEY);CREATE TABLE clap2_windows(id TEXT,ordinal INTEGER);CREATE TABLE track_audio_vectors(id TEXT PRIMARY KEY);
    CREATE TABLE audio_embedding_meta(pk INTEGER PRIMARY KEY,mood_vocab_hash TEXT);CREATE TABLE map_projection_meta(pk INTEGER PRIMARY KEY);
    CREATE TABLE clap2_source_revisions(id TEXT PRIMARY KEY,revision TEXT);
    INSERT INTO tracks(id) VALUES('a'),('b'),('new');INSERT INTO clap2_source_revisions VALUES('a','a-v1'),('b','b-v1');
    INSERT INTO clap2_recordings VALUES('a','Radar','1','2','3','4'),('b','Radar','1','5','3','4');
    INSERT INTO clap2_identity_vectors VALUES('a'),('b');INSERT INTO clap2_windows VALUES('a',0),('b',0);INSERT INTO track_audio_vectors VALUES('a'),('b');`);
  db.prepare('INSERT INTO clap2_generation VALUES(1,?,?,?)').run(CLAP2_GENERATION,JSON.stringify({model:{repo:'laion/clap2-medium-audioxl-s1B',revision:'8e299e83c08a291711490105e82a345abadb5cdb',checkpoint_sha256:'126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',dimension:640,dtype:'float32'}}),JSON.stringify({layout_version:1,vector_encoding:'float32-little-endian',status:'inactive-staging-only'}));
  db.prepare('INSERT INTO clap2_activation VALUES(1,?,?)').run(CLAP2_GENERATION,'fixture');
  try{await fn(db);}finally{db.close();}
}
const original={library:'Radar',deviceId:'1',fileId:'2',sizeBytes:'3',mtimeNs:'4'};
const currentRevision=(db:Database.Database,id:string)=>(db.prepare('SELECT revision FROM clap2_source_revisions WHERE id=?').get(id) as {revision:string}|undefined)?.revision;
test('unchanged rows and new unencoded IDs need no filesystem observations',()=>revisionFixture(async db=>{
  const result=await reconcileSourceRevisions(db,[...revisions,{id:'new',revision:'new-v1'}],{observe:async()=>{throw Error('unexpected observation');},admit:()=>{throw Error('unexpected admission');}});
  assert.deepEqual(result,{unchanged:2,observed:0,newlyBound:1,deferred:0,missingFromSource:0});assert.equal(currentRevision(db,'new'),'new-v1');
}));
test('changed revision checks only affected ID and withdraws stale vectors before encoding',()=>revisionFixture(async db=>{
  const observed:string[]=[];
  const changed=[{id:'a',revision:'a-v2'},revisions[1],{id:'new',revision:'new-v1'}];
  const deps={observe:async(id:string)=>{observed.push(id);return {path:'/music/a',source:{...original,mtimeNs:'5'}};},admit:(id:string,o:{source:typeof original})=>beginClap2Write(db,id,o.source)};
  const result=await reconcileSourceRevisions(db,changed,deps);assert.equal(result.observed,1);assert.deepEqual(observed,['a']);
  assert.equal(currentRevision(db,'a'),'a-v2');assert.equal(db.prepare("SELECT id FROM clap2_recordings WHERE id='a'").get(),undefined);assert.equal(db.prepare("SELECT id FROM track_audio_vectors WHERE id='a'").get(),undefined);assert.ok(db.prepare("SELECT id FROM clap2_recordings WHERE id='b'").get());
  assert.notEqual(acousticGeneration(db).token,'fixture');
  await reconcileSourceRevisions(db,changed,deps);assert.deepEqual(observed,['a']); // missing-ID backfill retries a without reopening the source revision
}));
test('metadata-only revision preserves physically unchanged acoustic data; failed observation remains pending',()=>revisionFixture(async db=>{
  const changed=[{id:'a',revision:'a-v2'},{id:'b',revision:'b-v2'}];
  const result=await reconcileSourceRevisions(db,changed,{observe:async id=>id==='a'?{path:'/music/a',source:original}:null,admit:(id,o)=>beginClap2Write(db,id,o.source)});
  assert.equal(result.observed,1);assert.equal(result.deferred,1);assert.equal(result.missingFromSource,1);
  assert.equal(currentRevision(db,'a'),'a-v2');assert.equal(currentRevision(db,'b'),'b-v1');assert.equal(acousticGeneration(db).token,'fixture');assert.equal(n(db,'clap2_recordings'),2);
}));
test('changed active token during observation cannot acknowledge the source revision',()=>revisionFixture(async db=>{
  const result=await reconcileSourceRevisions(db,[{id:'a',revision:'a-v2'},revisions[1]],{observe:async()=>{db.exec("UPDATE clap2_activation SET activation_token='new-token'");return {path:'/music/a',source:original};},admit:()=>{throw Error('stale admission');}});
  assert.equal(result.deferred,1);assert.equal(currentRevision(db,'a'),'a-v1');
}));
