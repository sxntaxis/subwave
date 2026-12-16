import {test} from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {captureTextAcousticSnapshot,publishTextAcousticSnapshot,withdrawTextEvidence} from '../src/music/clap2-text-evidence.js';
import {publishClap2Moods,clap2MoodHash,invalidateAcousticDerivations} from '../src/music/clap2-derived-evidence.js';
import {CLAP2_GENERATION} from '../src/music/clap2-generation-store.js';
import {queryArousalContrast,summarizeArousalContrast} from '../src/music/library-db/clap2-arousal-query.mjs';
import {arousalDiff,computeBaselines} from '../src/music/audio-calibration.js';
function fixture(fn:(db:Database.Database)=>void){
  const db=new Database(':memory:');
  db.exec(`CREATE TABLE tracks(id TEXT PRIMARY KEY,audio_moods TEXT,audio_mood_scores_json TEXT,text_vector_dirty INTEGER DEFAULT 0,map_x REAL,map_y REAL,energy TEXT);
    CREATE TABLE track_vectors(id TEXT PRIMARY KEY,embedding BLOB);CREATE TABLE clap2_activation(singleton INTEGER PRIMARY KEY,generation_id TEXT,activation_token TEXT);
    CREATE TABLE clap2_generation(singleton INTEGER PRIMARY KEY,generation_id TEXT);CREATE TABLE clap2_recordings(id TEXT PRIMARY KEY,historical_state TEXT);
    CREATE TABLE audio_embedding_meta(pk INTEGER PRIMARY KEY,model TEXT,dim INTEGER,set_at TEXT,mood_vocab_hash TEXT);CREATE TABLE map_projection_meta(pk INTEGER PRIMARY KEY);
    INSERT INTO tracks(id,audio_moods,energy) VALUES('a','["old"]','high'),('b','["stable"]','low'),('c',NULL,'medium');
    INSERT INTO track_vectors VALUES('a',x'01'),('b',x'02'),('c',x'03');INSERT INTO clap2_recordings VALUES('a','complete'),('b','complete');`);
  db.prepare('INSERT INTO clap2_generation VALUES(1,?)').run(CLAP2_GENERATION);
  db.prepare('INSERT INTO clap2_activation VALUES(1,?,?)').run(CLAP2_GENERATION,'token');
  try{fn(db);}finally{db.close();}
}
const result:Parameters<typeof publishClap2Moods>[3]={calibrated:true,rows:[{id:'a',scores:{new:1},moods:['new']},{id:'b',scores:{stable:1},moods:['stable']}]};
const ids=(db:Database.Database)=>(db.prepare('SELECT id FROM track_vectors ORDER BY id').all() as {id:string}[]).map(r=>r.id);
const dirty=(db:Database.Database)=>(db.prepare('SELECT id FROM tracks WHERE text_vector_dirty=1 ORDER BY id').all() as {id:string}[]).map(r=>r.id);
test('mood change withdraws only affected text vector, fences in-flight publication, preserves energy',()=>fixture(db=>{
  const snapshot=captureTextAcousticSnapshot(db,['a','b']);
  assert.equal(publishClap2Moods(db,'token','vocab',result),true);
  assert.deepEqual(ids(db),['b','c']);assert.deepEqual(dirty(db),['a']);
  const written:string[]=[];assert.equal(publishTextAcousticSnapshot(db,snapshot,['a','b'],id=>written.push(id)),1);assert.deepEqual(written,['b']);
  const fresh=captureTextAcousticSnapshot(db,['a']);assert.equal(publishTextAcousticSnapshot(db,fresh,['a'],id=>{db.prepare('INSERT INTO track_vectors VALUES(?,?)').run(id,Buffer.from([4]));db.prepare('UPDATE tracks SET text_vector_dirty=0 WHERE id=?').run(id);}),1);
  assert.deepEqual(ids(db),['a','b','c']);assert.deepEqual(dirty(db),[]);assert.equal((db.prepare("SELECT energy FROM tracks WHERE id='a'").get() as {energy:string}).energy,'high');
  assert.equal(publishClap2Moods(db,'token','vocab',result),true);assert.deepEqual(ids(db),['a','b','c']);
}));
test('confirmed change withdraws vector and stale generation cannot publish',()=>fixture(db=>{
  const snapshot=captureTextAcousticSnapshot(db,['a','b']);
  db.transaction(()=>invalidateAcousticDerivations(db,'a'))();assert.deepEqual(ids(db),['b','c']);assert.deepEqual(dirty(db),['a']);
  db.exec("UPDATE clap2_activation SET activation_token='next'");assert.equal(publishTextAcousticSnapshot(db,snapshot,['a','b'],()=>assert.fail('stale write')),0);
  const fresh=captureTextAcousticSnapshot(db,['b']);db.exec("DELETE FROM tracks WHERE id='b'");assert.equal(publishTextAcousticSnapshot(db,fresh,['b'],()=>assert.fail('pruned write')),0);
}));
test('withdrawal and publication rollback together on SQL error',()=>fixture(db=>{
  assert.throws(()=>withdrawTextEvidence(db,['a']),/transaction/);
  db.exec("CREATE TRIGGER deny_mood BEFORE UPDATE OF audio_mood_scores_json ON tracks WHEN NEW.id='b' BEGIN SELECT RAISE(ABORT,'failed'); END;");
  assert.throws(()=>publishClap2Moods(db,'token','vocab',result),/failed/);assert.deepEqual(ids(db),['a','b','c']);assert.deepEqual(dirty(db),[]);
}));
const scores=(high:boolean)=>({energetic:high?.8:.2,driving:high?.6:.1,calm:high?.1:.6,reflective:high?.2:.8});
const rows=Array.from({length:200},(_,i)=>({id:String(i),scores:JSON.stringify(scores(i%2===0))}));
test('continuous contrast uses full library reference, agrees with existing axis math, missing stays unknown',()=>{
  const summary=summarizeArousalContrast(rows,['0','1','missing'])!;
  assert.equal(summary.reference_recordings,200);assert.equal(summary.covered,2);assert.equal(summary.unknown,1);assert.equal(summary.median,0);
  const baseline=computeBaselines(rows.map(r=>JSON.parse(r.scores)));assert.ok(Math.abs(summary.max!-arousalDiff(scores(true),baseline)!)<1e-9);assert.ok(Math.abs(summary.min!-arousalDiff(scores(false),baseline)!)<1e-9);
  assert.equal(summarizeArousalContrast(rows.slice(0,199),['0']),null);
  assert.equal(summarizeArousalContrast(rows.map(r=>({...r,scores:JSON.stringify(scores(true))})),['0']),null);
  assert.equal(summarizeArousalContrast([...rows,{id:'bad',scores:'invalid'}],['0']),null);
});
test('worker contrast refuses stale or uncalibrated score stamps',()=>fixture(db=>{
  db.exec('DELETE FROM tracks;DELETE FROM clap2_recordings;');
  const insert=db.prepare('INSERT INTO tracks(id,audio_mood_scores_json) VALUES(?,?)'),record=db.prepare("INSERT INTO clap2_recordings VALUES(?,'complete')");
  for(const row of rows){insert.run(row.id,row.scores);record.run(row.id);}
  const stamp=clap2MoodHash('vocab','token',true);db.prepare('INSERT INTO audio_embedding_meta VALUES(1,?,?,?,?)').run(CLAP2_GENERATION,640,'date',stamp);
  assert.equal(queryArousalContrast(db,['0'],'wrong'),null);assert.equal(queryArousalContrast(db,['0'],stamp)?.covered,1);
  db.prepare('UPDATE audio_embedding_meta SET mood_vocab_hash=?').run(clap2MoodHash('vocab','token',false));assert.equal(queryArousalContrast(db,['0'],stamp),null);
}));
