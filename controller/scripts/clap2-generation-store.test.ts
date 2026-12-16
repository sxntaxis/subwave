import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { CLAP2_GENERATION, StagedClap2Reader } from '../src/music/clap2-generation-store.js';
import { endpointCosine } from '../src/music/clap2-temporal.js';

function fixture() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE generation(singleton INTEGER, generation_id TEXT, manifest_json TEXT, provenance_json TEXT);
    CREATE TABLE recordings(id TEXT, library TEXT, historical_state TEXT, source_device_id TEXT, source_file_id TEXT,
      source_size_bytes TEXT, source_mtime_ns TEXT, source_frames INTEGER, sample_rate_hz INTEGER, source_channels INTEGER, identity_f32le BLOB);
    CREATE TABLE windows(id TEXT, ordinal INTEGER, start_frame INTEGER, end_frame INTEGER, raw_norm REAL, rms_linear REAL, vector_f32le BLOB);`);
  db.prepare('INSERT INTO generation VALUES (1,?,?,?)').run(CLAP2_GENERATION, JSON.stringify({model:{repo:'laion/clap2-medium-audioxl-s1B',revision:'8e299e83c08a291711490105e82a345abadb5cdb',checkpoint_sha256:'126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',dimension:640,dtype:'float32'}}), JSON.stringify({layout_version:1,vector_encoding:'float32-little-endian',status:'inactive-staging-only'}));
  const blob = (i: number) => { const b=Buffer.alloc(2560); b.writeFloatLE(1,i*4); return b; };
  const insert = db.prepare('INSERT INTO recordings VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  insert.run('a','Radar','complete','1','2','3','1789935588360637237',1000,10,2,blob(1));
  insert.run('b','Radar','unreadable','1','2','3','4',null,null,null,null);
  const w = db.prepare('INSERT INTO windows VALUES (?,?,?,?,?,?,?)');
  [0,150,450,750,900].forEach((s,i)=>w.run('a',i,s,s+100,2,.1,blob(i)));
  return db;
}
test('reader restores distinct five windows and precise historical identity',()=>{
  const db=fixture(); try {
    const reader=new StagedClap2Reader(db);const r=reader.read('a');assert.equal(r.status,'available');
    if(r.status!=='available')throw new Error('missing evidence');
    assert.equal(r.historicalSource.mtimeNs,'1789935588360637237');
    assert.deepEqual(r.temporal.windows.map(w=>w.vector.indexOf(1)),[0,1,2,3,4]);
    assert.equal(r.identity.values[1],1);assert.equal(endpointCosine(r.temporal,r.temporal,CLAP2_GENERATION),0);
    r.temporal.windows[0].vector[0]=0; const again=reader.read('a');assert.equal(again.status,'available');
    if(again.status==='available')assert.equal(again.temporal.windows[0].vector[0],1);
  } finally {db.close();}
});
test('reader distinguishes missing, historical unavailable and malformed rows',()=>{
  const db=fixture();try{
    const reader=new StagedClap2Reader(db);
    assert.equal(reader.read('b').status,'historical-unavailable');assert.equal(reader.read('absent').status,'unknown');
    db.prepare('DELETE FROM windows WHERE id=? AND ordinal=4').run('a');assert.equal(reader.read('a').status,'invalid');
  }finally{db.close();}
});
test('reader refuses incompatible generation and corrupted vector',()=>{
  const db=fixture();try{
    const reader=new StagedClap2Reader(db);db.prepare('UPDATE windows SET vector_f32le=? WHERE ordinal=0').run(Buffer.alloc(2560));
    assert.equal(reader.read('a').status,'invalid');db.exec("UPDATE generation SET generation_id='legacy'");
    assert.throws(()=>new StagedClap2Reader(db),/Unexpected CLAP2 generation/);
  }finally{db.close();}
});
