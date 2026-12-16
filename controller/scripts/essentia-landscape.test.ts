import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import Database from 'better-sqlite3';
import { readEssentiaLandscape, summarizeEssentiaScope, validLandscapeScopes } from '../src/music/essentia-landscape.mjs';

function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'essentia-landscape-'));
  const index=join(dir,'index.sqlite'), source=join(dir,'source.sqlite');
  const models={fixture:'model'}, hash=createHash('sha256').update(JSON.stringify(models)).digest('hex');
  const provenance=JSON.stringify({models,sample_rate:16000,window_policy:'up to five non-overlapping 10s windows: start, quartiles, end',inference_aggregation:'mean over model patches per segment'});
  const db=new Database(index), src=new Database(source);
  db.exec(`CREATE TABLE contract(id INTEGER,version INTEGER,models_sha256 TEXT);
    CREATE TABLE cursor_state(id INTEGER,segment_id INTEGER); INSERT INTO cursor_state VALUES(1,7);
    CREATE TABLE evidence(analysis_id INTEGER PRIMARY KEY,track_id TEXT,run_id TEXT,source_path TEXT,source_size INTEGER,source_mtime_ns INTEGER,expected_windows INTEGER,indexed_windows INTEGER,provenance_json TEXT,ready INTEGER);
    CREATE TABLE head_summary(analysis_id INTEGER,model_id TEXT,class_name TEXT,mean REAL,minimum REAL,maximum REAL,valid_windows INTEGER,expected_windows INTEGER,PRIMARY KEY(analysis_id,model_id,class_name));`);
  src.exec(`CREATE TABLE track_analysis(analysis_id INTEGER PRIMARY KEY,track_id TEXT,source_size INTEGER,source_mtime_ns INTEGER,status TEXT,run_id TEXT);
    CREATE TABLE source_inventory(track_id TEXT PRIMARY KEY,source_path TEXT,nav_missing INTEGER,path_status TEXT);
    CREATE TABLE analysis_run(run_id TEXT PRIMARY KEY,code_version TEXT,provenance_json TEXT);`);
  db.prepare('INSERT INTO contract VALUES(1,3,?)').run(hash);
  src.prepare('INSERT INTO analysis_run VALUES(?,?,?)').run('run','essentia-window-v1',provenance);
  for(const [i,id] of ['a','b','stale','ambiguous','ambiguous','no-heads','bad-windows'].entries()) {
    const analysisId=i+1, file=join(dir,'does-not-exist',id);
    src.prepare('INSERT OR IGNORE INTO source_inventory VALUES(?,?,0,?)').run(id,file,'mapped');
    src.prepare('INSERT INTO track_analysis VALUES(?,?,?,?,?,?)').run(analysisId,id,123,456,'complete','run');
    db.prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?,1)').run(analysisId,id,'run',file,123,id==='stale'?999:456,5,id==='bad-windows'?4:5,provenance);
    if(id==='no-heads') continue;
    db.prepare('INSERT INTO head_summary VALUES(?,?,?,?,?,?,?,?)').run(analysisId,'deam-msd-musicnn-2','arousal',id==='a'?2:8,1,9,5,5);
    db.prepare('INSERT INTO head_summary VALUES(?,?,?,?,?,?,?,?)').run(analysisId,'deam-msd-musicnn-2','valence',id==='a'?7:3,1,9,3,5);
    db.prepare('INSERT INTO head_summary VALUES(?,?,?,?,?,?,?,?)').run(analysisId,'mtg_jamendo_instrument-discogs-effnet-1','piano',.75,0,1,5,5);
    db.prepare('INSERT INTO head_summary VALUES(?,?,?,?,?,?,?,?)').run(analysisId,'timbre-discogs-effnet-1','bright',2,0,2,5,5);
  }
  db.close();src.close();
  return {dir,index,source,hash,cleanup:()=>rmSync(dir,{recursive:true,force:true})};
}
test('full scope and overlapping subsets, native scales, coverage and joint bins',()=>{
  const f=fixture();try {
    const result=readEssentiaLandscape(f.index,f.source,f.hash,{configured:['a','b','stale','ambiguous','no-heads','bad-windows','unknown'],currentDiscovery:['b'],hardPolicyCeiling:['a','b']});
    assert.ok(result);assert.equal(result.status,'indexed_observation');
    const a=result.scopes.configured;
    assert.equal(a.recordings,7);assert.equal(a.source_matched_indexed,3);assert.equal(a.with_valid_scores,2);assert.equal(a.missing_or_unmatched,4);
    assert.equal(a.metrics.arousal.median,5);assert.equal(a.metrics.arousal.full_window_coverage,2);
    assert.equal(a.metrics.valence.full_window_coverage,0);assert.equal(a.metrics.brightness.covered,0);
    assert.equal(a.metrics['instrument:piano'].median,.75);assert.equal(a.joint[0].below_at_or_above,1);assert.equal(a.joint[0].at_or_above_below,1);
    assert.equal(result.scopes.currentDiscovery.metrics.arousal.median,8);assert.equal(result.scopes.hardPolicyCeiling.metrics.arousal.covered,2);
    assert.ok(!JSON.stringify(result).includes('does-not-exist'));assert.ok(!JSON.stringify(result).includes('source_path'));
  } finally { f.cleanup(); }
});
test('bad contract, duplicate scopes, unknown scope and empty scope',()=>{
  const f=fixture();try {
    assert.equal(validLandscapeScopes({configured:['a','a']}),false);
    assert.equal(validLandscapeScopes({arbitrary:['a']}),false);
    assert.equal(readEssentiaLandscape(f.index,f.source,'0'.repeat(64),{configured:['a']}),null);
    const result=readEssentiaLandscape(f.index,f.source,f.hash,{configured:[]});assert.ok(result);
    assert.equal(result.scopes.configured.recordings,0);assert.equal(result.scopes.configured.metrics.arousal.median,null);
  } finally { f.cleanup(); }
});
test('all 28172 requested IDs enter aggregate, not just twelve or top 128',()=>{
  const ids=Array.from({length:28172},(_,i)=>`id-${i}`);
  const records=new Map(ids.slice(0,-1).map((id,i)=>[id,new Map([['arousal',{value:i===28170?9:1,full:true}]])]));
  const result=summarizeEssentiaScope(ids,records);
  assert.equal(result.recordings,28172);assert.equal(result.metrics.arousal.covered,28171);assert.equal(result.metrics.arousal.missing,1);assert.equal(result.metrics.arousal.max,9);
});
function request(path:string,value:unknown):Promise<any> {
  return new Promise((resolve,reject)=>{const socket=createConnection(path);let data='';socket.setEncoding('utf8');
    socket.setTimeout(18000,()=>socket.destroy(Error('deadline')));socket.on('error',reject);
    socket.on('connect',()=>socket.write(JSON.stringify(value)+'\n'));socket.on('data',chunk=>data+=chunk);
    socket.on('end',()=>{try{resolve(JSON.parse(data));}catch(e){reject(e);}});});
}
test('private socket worker accepts large whole-cohort request without leaking IDs',async()=>{
  const f=fixture(), socketDir=join(f.dir,'socket');mkdirSync(socketDir);
  const v1=join(f.dir,'v1.sqlite');writeFileSync(v1,'fixture');
  for(const [path,version] of [[v1,2],[f.index,3]] as const) writeFileSync(`${path}.ready`,JSON.stringify({version,ready:true,updated_ms:Date.now(),models_sha256:f.hash}));
  const child=spawn(process.execPath,['src/music/essentia-socket-server.mjs',socketDir,v1,f.source,f.index],{stdio:'ignore'});
  try {
    const socket=join(socketDir,'evidence.sock');
    for(let i=0;i<100&&!existsSync(socket);i++) await new Promise(r=>setTimeout(r,30));
    assert.ok(existsSync(socket));
    const ids=['a','b',...Array.from({length:3000},(_,i)=>`unindexed-recording-${i}`)];
    const result=await request(socket,{version:2,op:'catalogueLandscape',scopes:{configured:ids}});
    assert.ok(result);assert.equal(result.scopes.configured.recordings,3002);assert.equal(result.scopes.configured.source_matched_indexed,2);
    assert.ok(!JSON.stringify(result).includes('unindexed-recording'));
  } finally { if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit');}f.cleanup(); }
});
