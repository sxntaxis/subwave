import { activateImportedClap2, rollbackClap2 } from '../src/music/clap2-cutover.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import { Clap2LibraryIndex, importClap2Generation } from '../src/music/clap2-library-index.js';
import { queryAcousticLandscape } from '../src/music/library-db/clap2-landscape-query.mjs';
import { beginClap2Write, commitClap2Write, invalidateClap2Write, pruneClap2Evidence } from '../src/music/clap2-generation-write.js';
import { CLAP2_ROLES } from '../src/music/clap2-temporal.js';
import { clearAcousticDerivations, scoreClap2Moods, publishClap2Moods, publishAcousticMap } from '../src/music/clap2-derived-evidence.js';
import { acousticGeneration } from '../src/music/library-db/acoustic-generation.mjs';
const vector=(i:number)=>{const v=new Float32Array(640);v[i]=1;return v;};
const blob=(i:number)=>{const b=Buffer.alloc(2560);b.writeFloatLE(1,i*4);return b;};
function withFixture(fn:(source:Database.Database,target:Database.Database)=>void, absent?:string, corrupt=false) {
  const dir=mkdtempSync(join(tmpdir(),'clap2-index-test-'));
  const path=join(dir,'source.db');
  const writer=new Database(path);
  writer.exec(`CREATE TABLE generation(singleton INTEGER, generation_id TEXT, manifest_json TEXT, provenance_json TEXT);
    CREATE TABLE recordings(id TEXT PRIMARY KEY,library TEXT,historical_state TEXT,historical_reason TEXT,source_device_id TEXT,source_file_id TEXT,source_size_bytes TEXT,source_mtime_ns TEXT,source_frames INTEGER,sample_rate_hz INTEGER,source_channels INTEGER,identity_f32le BLOB);
    CREATE TABLE windows(id TEXT,ordinal INTEGER,start_frame INTEGER,end_frame INTEGER,raw_norm REAL,rms_linear REAL,vector_f32le BLOB);`);
  writer.prepare('INSERT INTO generation VALUES (1,?,?,?)').run(CLAP2_GENERATION,JSON.stringify({model:{repo:'laion/clap2-medium-audioxl-s1B',revision:'8e299e83c08a291711490105e82a345abadb5cdb',checkpoint_sha256:'126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',dimension:640,dtype:'float32'}}),JSON.stringify({layout_version:1,vector_encoding:'float32-little-endian',status:'inactive-staging-only'}));
  const r=writer.prepare('INSERT INTO recordings VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const w=writer.prepare('INSERT INTO windows VALUES (?,?,?,?,?,?,?)');
  for(const [id,identity,start,finish] of [['a',0,0,1],['b',2,1,2],['c',0,2,0]] as const) {
    r.run(id,'Radar','complete',null,'1','2','3','1789935588360637237',1000,10,2,blob(identity));
    [0,150,450,750,900].forEach((s,i)=>w.run(id,i,s,s+100,2,.1,blob(i===0?start:i===4?finish:identity)));
  }
  r.run('d','Radar','unreadable','fixture','1','2','3','4',null,null,null,null);
  if(corrupt)writer.prepare('UPDATE windows SET vector_f32le=? WHERE id=? AND ordinal=4').run(Buffer.alloc(2560),'c');
  writer.close();
  const source=new Database(path,{readonly:true,fileMustExist:true});
  const target=new Database(':memory:');sqliteVec.load(target);
  target.exec('CREATE TABLE tracks(id TEXT PRIMARY KEY, audio_moods TEXT, audio_mood_scores_json TEXT, map_x REAL, map_y REAL, text_vector_dirty INTEGER DEFAULT 0);CREATE TABLE audio_embedding_meta(pk INTEGER PRIMARY KEY,model TEXT,dim INTEGER,set_at TEXT,mood_vocab_hash TEXT);CREATE TABLE map_projection_meta(pk INTEGER PRIMARY KEY,algo TEXT,space TEXT,count INTEGER,set_at TEXT);CREATE VIRTUAL TABLE track_audio_vectors USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[512] distance_metric=cosine);CREATE VIRTUAL TABLE track_vectors USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[768] distance_metric=cosine);');
  const legacy=Buffer.alloc(2048);legacy.writeFloatLE(1,0);
  target.prepare('INSERT INTO track_audio_vectors VALUES (?,?)').run('a',legacy);
  for(const id of ['a','b','c','d'])if(id!==absent)target.prepare('INSERT INTO tracks(id) VALUES (?)').run(id);
  try{fn(source,target);}finally{source.close();target.close();rmSync(dir,{recursive:true,force:true});}
}
test('import builds a 640-D index without touching legacy data and exposes different identity/boundary evidence',()=>withFixture((source,target)=>{
  assert.deepEqual(importClap2Generation(target,source),{generation:CLAP2_GENERATION,complete:3,unavailable:1,windows:15});
  assert.equal((target.prepare('SELECT count(*) n FROM track_audio_vectors').get() as {n:number}).n,1);
  const index=new Clap2LibraryIndex(target);
  assert.equal(index.similar('a',1)[0].id,'c');
  assert.equal(index.similar('a',1,new Set(['c']))[0].id,'b');
  assert.deepEqual(index.search({generation:'legacy',values:vector(0)},1),[]);
  const q={generation:CLAP2_GENERATION,values:vector(1)};
  const results=index.compare('a',['c','b','d','missing'],q,{generation:CLAP2_GENERATION,values:vector(2)});
  assert.deepEqual(results.map(r=>r.id),['c','b','d','missing']);
  assert.equal(results[0].identity,1);assert.equal(results[0].endpoint,0);
  assert.equal(results[1].identity,0);assert.equal(results[1].endpoint,1);
  assert.equal(results[1].affinities?.length,5);assert.equal(results[1].coverage?.peakCosine,1);
  assert.equal(results[1].ordered?.bottleneckCosine,1);
  assert.equal(results[2].status,'historical-unavailable');assert.equal(results[3].status,'unknown');
  assert.throws(()=>importClap2Generation(target,source),/already exists/);
  assert.equal(index.similar('a',1)[0].id,'c');
}));
for(const mode of ['absent','corrupt'] as const)test(`atomic refusal on ${mode} staging input`,()=>withFixture((source,target)=>{
  assert.throws(()=>importClap2Generation(target,source));
  assert.equal(target.prepare("SELECT 1 FROM sqlite_master WHERE name='clap2_generation'").get(),undefined);
  assert.equal((target.prepare('SELECT count(*) n FROM track_audio_vectors').get() as {n:number}).n,1);
},mode==='absent'?'c':undefined,mode==='corrupt'));

test('native landscape sees only the requested cohort and refuses inactive generation',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);
  const job={ids:['b','d','unknown'],predecessorId:'a',generation:CLAP2_GENERATION,activationToken:'fixture'};
  assert.throws(()=>queryAcousticLandscape(target,job),/inactive generation/);
  target.exec('CREATE TABLE clap2_activation(singleton INTEGER PRIMARY KEY,generation_id TEXT,activation_token TEXT)');
  target.prepare('INSERT INTO clap2_activation VALUES (1,?,?)').run(CLAP2_GENERATION,'fixture');
  const s=queryAcousticLandscape(target,job);
  assert.deepEqual(s.coverage,{available:1,historical_unavailable:1,unknown:1,invalid:0});
  assert.equal(s.distributions.predecessor_finish_start_cosine.median,1);
  assert.equal(s.distributions.predecessor_identity_cosine.median,0);
  target.prepare('UPDATE clap2_activation SET activation_token=?').run('retired');
  assert.throws(()=>queryAcousticLandscape(target,job),/inactive generation/);
}));

// Incremental write/withdraw paths use the same native vec0 and imported schema.
const original={library:'Radar',deviceId:'1',fileId:'2',sizeBytes:'3',mtimeNs:'1789935588360637237'};
const encoded=(id:string)=>({identity:{generation:CLAP2_GENERATION,values:vector(3)},temporal:{id,generation:CLAP2_GENERATION,sourceFrames:1000,sampleRateHz:10,sourceChannels:2,windows:[0,150,450,750,900].map((s,i)=>({role:CLAP2_ROLES[i],startFrame:s,endFrame:s+100,rawNorm:2,rmsLinear:.1,vector:vector(3)}))}});
function activate(target:Database.Database) {
  target.exec('CREATE TABLE clap2_activation(singleton INTEGER PRIMARY KEY,generation_id TEXT,activation_token TEXT)');
  target.prepare('INSERT INTO clap2_activation VALUES(1,?,?)').run(CLAP2_GENERATION,'fixture');
}
test('incremental publish is active-only, all five windows atomic, and invalidates outstanding tickets',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);
  target.prepare('INSERT INTO tracks(id) VALUES (?)').run('new');
  assert.equal(beginClap2Write(target,'new',original),null);
  activate(target);
  const a=beginClap2Write(target,'a',original)!,job=beginClap2Write(target,'new',original)!;
  assert.ok(a&&job);assert.equal(commitClap2Write(target,job,encoded('wrong'),original),false);
  assert.equal(commitClap2Write(target,job,encoded('new'),original),true);
  assert.equal(commitClap2Write(target,a,encoded('a'),original),false);
  const row=new Clap2LibraryIndex(target).read('new');assert.equal(row.status,'available');
  if(row.status==='available'){assert.equal(row.temporal.windows.length,5);assert.deepEqual(row.identity.values,vector(3));}
  assert.equal((target.prepare('SELECT count(*) n FROM clap2_incremental_admission').get() as {n:number}).n,1);
  assert.equal(new Clap2LibraryIndex(target).similar('new',1).length,1);
}));
test('confirmed source change withdraws old evidence, even if encoding fails or changes again',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);activate(target);
  const changed={...original,mtimeNs:'1789935588360637238'};
  const job=beginClap2Write(target,'a',changed)!;
  assert.equal(new Clap2LibraryIndex(target).read('a').status,'unknown');
  assert.equal(target.prepare('SELECT 1 FROM track_audio_vectors WHERE id=?').get('a'),undefined);
  assert.equal(commitClap2Write(target,job,encoded('a'),original),false);
  const fresh=beginClap2Write(target,'a',changed)!;assert.equal(commitClap2Write(target,fresh,encoded('a'),changed),true);
  const refresh=beginClap2Write(target,'a',changed)!;
  assert.equal(commitClap2Write(target,refresh,encoded('a'),original),false);
  assert.equal(new Clap2LibraryIndex(target).read('a').status,'unknown');
}));
test('prune removes inactive and active rows, prevents late resurrection, and rolls back on error',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);
  assert.throws(()=>pruneClap2Evidence(target,['b']),/transaction/);
  target.transaction(()=>pruneClap2Evidence(target,['b']))();
  assert.equal(new Clap2LibraryIndex(target).read('b').status,'unknown');
  activate(target);const job=beginClap2Write(target,'a',original)!;
  assert.throws(()=>target.transaction(()=>{pruneClap2Evidence(target,['a']);throw Error('rollback');})(),/rollback/);
  assert.equal(new Clap2LibraryIndex(target).read('a').status,'available');
  target.transaction(()=>{pruneClap2Evidence(target,['a']);target.prepare('DELETE FROM tracks WHERE id=?').run('a');})();
  assert.equal(commitClap2Write(target,job,encoded('a'),original),false);
  assert.equal(new Clap2LibraryIndex(target).read('a').status,'unknown');
}));
test('a failed window write rolls back identity, windows, admission and token',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);activate(target);
  const job=beginClap2Write(target,'a',original)!;
  target.exec("CREATE TRIGGER reject_window BEFORE INSERT ON clap2_windows WHEN NEW.ordinal=3 BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;");
  assert.throws(()=>commitClap2Write(target,job,encoded('a'),original),/fixture rollback/);
  const record=new Clap2LibraryIndex(target).read('a');assert.equal(record.status,'available');
  if(record.status==='available')assert.deepEqual(record.identity.values,vector(0));
  assert.equal((target.prepare('SELECT activation_token FROM clap2_activation').get() as {activation_token:string}).activation_token,'fixture');
  assert.equal(target.prepare("SELECT 1 FROM sqlite_master WHERE name='clap2_incremental_admission'").get(),undefined);
}));


test('failed transfer invalidation is fenced against a newer write',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);activate(target);
  const old=beginClap2Write(target,'a',original)!;
  const current=beginClap2Write(target,'a',original)!;
  assert.equal(commitClap2Write(target,current,encoded('a'),original),true);
  const changed={...original,mtimeNs:'1789935588360637238'};
  assert.equal(invalidateClap2Write(target,old,changed),false);
  assert.equal(new Clap2LibraryIndex(target).read('a').status,'available');
  const latest=beginClap2Write(target,'a',original)!;
  assert.equal(invalidateClap2Write(target,latest,changed),true);
  assert.equal(new Clap2LibraryIndex(target).read('a').status,'unknown');
}));

test('derived evidence reset, publication and stale-token rejection',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);activate(target);
  target.exec("UPDATE tracks SET audio_moods='[\"legacy\"]',audio_mood_scores_json='{}',map_x=.5,map_y=.5");
  target.prepare('INSERT INTO track_vectors VALUES (?,?)').run('a',Buffer.alloc(3072));
  assert.throws(()=>clearAcousticDerivations(target),/transaction/);
  target.transaction(()=>clearAcousticDerivations(target))();
  assert.equal((target.prepare('SELECT count(*) n FROM track_vectors').get() as {n:number}).n,0);
  assert.equal((target.prepare('SELECT count(*) n FROM tracks WHERE audio_moods IS NOT NULL OR map_x IS NOT NULL').get() as {n:number}).n,0);
  const result=scoreClap2Moods(['a','b','c'].map(id=>({id,vector:vector(0)})),['calm'],[{generation:CLAP2_GENERATION,values:vector(0)}]);
  assert.equal(publishClap2Moods(target,'stale','vocab',result),false);
  assert.throws(()=>publishClap2Moods(target,'fixture','vocab',{...result,rows:result.rows.slice(1)}),/cohort/);
  assert.equal(publishClap2Moods(target,'fixture','vocab',result),true);
  const generation=acousticGeneration(target);
  assert.equal(publishAcousticMap(target,generation,'umap-1',[{id:'a',x:.2,y:.3}]),true);
  const changed={...original,mtimeNs:'1789935588360637238'};
  assert.ok(beginClap2Write(target,'a',changed));
  const row=target.prepare('SELECT audio_moods,map_x,text_vector_dirty FROM tracks WHERE id=?').get('a');
  assert.deepEqual(row,{audio_moods:null,map_x:null,text_vector_dirty:1});
  assert.equal(publishClap2Moods(target,'fixture','vocab',result),false);
  assert.equal(publishAcousticMap(target,generation,'umap-1',[{id:'a',x:.9,y:.9}]),false);
}));

test('failed derived publication rolls back existing mood labels and map coordinates',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);activate(target);
  target.exec(`UPDATE tracks SET audio_moods='["old"]',map_x=.5,map_y=.5;
    CREATE TRIGGER reject_mood BEFORE UPDATE OF audio_mood_scores_json ON tracks WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;`);
  const result=scoreClap2Moods(['a','b','c'].map(id=>({id,vector:vector(0)})),['calm'],[{generation:CLAP2_GENERATION,values:vector(0)}]);
  assert.throws(()=>publishClap2Moods(target,'fixture','vocab',result),/fixture rollback/);
  assert.deepEqual(target.prepare('SELECT audio_moods FROM tracks WHERE id=?').get('a'),{audio_moods:'["old"]'});
  target.exec(`CREATE TRIGGER reject_map BEFORE UPDATE OF map_x ON tracks WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;`);
  assert.throws(()=>publishAcousticMap(target,acousticGeneration(target),'umap-1',[{id:'a',x:.1,y:.2},{id:'b',x:.3,y:.4}]),/fixture rollback/);
  assert.deepEqual(target.prepare('SELECT map_x FROM tracks WHERE id=?').get('a'),{map_x:.5});
}));

test('native vec0 import, offline activation and acoustic rollback preserve actual index rows',()=>withFixture((source,target)=>{
  importClap2Generation(target,source);
  target.exec(`INSERT INTO audio_embedding_meta VALUES(1,'legacy',512,'fixture','legacy-mood');`);
  const a=activateImportedClap2(target,{complete:3,unavailable:1,windows:15},['a','b','c','d'].map(id=>({id,revision:id+'-v1'})));
  assert.equal(acousticGeneration(target).kind,'clap2');
  assert.equal(new Clap2LibraryIndex(target).similar('a',1)[0].id,'c');
  const b=rollbackClap2(target,a.token);
  assert.equal(acousticGeneration(target).kind,'legacy');assert.equal(b.legacyVectors,1);
}));
