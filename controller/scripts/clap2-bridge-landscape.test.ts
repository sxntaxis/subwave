import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { decodeLandscapeRecording } from '../src/music/library-db/clap2-landscape-query.mjs';
import { discoverBridgeLandscape, scoreBridgeRecording, queryBridgeLandscape } from '../src/music/library-db/clap2-bridge-query.mjs';
import { readClap2Bridges,projectBridgeLandscape } from '../src/music/clap2-bridge-landscape.js';
import { CLAP2_ID } from '../src/music/library-db/acoustic-generation.mjs';
const blob=axis=>{const b=Buffer.alloc(2560);b.writeFloatLE(axis<0?-1:1,Math.abs(axis)*4);return b;};
function raw(id,axes,short=false){
 const recording={id,library:'private',historical_state:'complete',source_device_id:'1',source_file_id:'2',source_size_bytes:'3',source_mtime_ns:'4',source_frames:short?80:1000,sample_rate_hz:10,source_channels:2,identity_f32le:blob(axes[2])};
 const windows=(short?[0,0,0,0,0]:[0,150,450,750,900]).map((start,ordinal)=>({ordinal,start_frame:start,end_frame:start+(short?80:100),raw_norm:1,rms_linear:.1,vector_f32le:blob(axes[ordinal])}));
 return {recording,windows};
}
const fixtures=[raw('from',[3,3,3,3,1]),raw('target',[2,3,3,3,3]),raw('nearest',[1,1,1,1,1]),raw('bridge',[1,1,3,2,2]),raw('reverse',[2,2,3,1,1]),raw('interior',[3,1,3,2,3]),raw('short',[1,1,1,1,1],true)];
const records=new Map(fixtures.map(r=>[r.recording.id,decodeLandscapeRecording(r.recording.id,r.recording,r.windows)]));
const read=id=>records.get(id)??{status:'unknown'};
const job={ids:['reverse','bridge','interior','short','missing','from','target'],targetIds:['target','nearest','from','unknown'],fromId:'from',toId:'target'};
test('directed endpoint and ordered development are independent; no invented short-track evolution',()=>{
 const a=scoreBridgeRecording(read('bridge'),read('from'),read('target'));
 assert.ok(a?.development);assert.deepEqual(a.boundary,{from:1,to:1});assert.equal(a.development.from,1);assert.equal(a.development.to,1);
 const b=scoreBridgeRecording(read('reverse'),read('from'),read('target'));assert.ok(b?.development);assert.deepEqual(b.boundary,{from:0,to:0});assert.equal(Math.min(b.development.from,b.development.to),0);
 const c=scoreBridgeRecording(read('interior'),read('from'),read('target'));assert.ok(c?.development);assert.deepEqual(c.boundary,{from:0,to:0});assert.equal(c.development.from,1);assert.equal(c.development.to,1);assert.ok(c.development.intervals[0].end_frame<=c.development.intervals[1].start_frame);
 assert.equal(scoreBridgeRecording(read('short'),read('from'),read('target'))?.development,null);
});
test('whole scoped cohort, no anchor or missing-ID leakage, two independent ranks',()=>{
 const r=discoverBridgeLandscape(job,read);assert.ok(r);assert.equal(r.recordings,7);assert.equal(r.covered,6);assert.equal(r.target_covered,2);assert.equal(r.target_excluded_predecessor,1);
 const t=r.targets[0];assert.equal(t.id,'target');assert.equal(t.boundary.observed,4);assert.equal(t.development.observed,3);assert.equal(t.excluded_anchor_ids,2);assert.equal(t.boundary.examples[0].id,'bridge');
 assert.equal(t.development.examples[0].id,'bridge');assert.equal(t.development.examples[1].id,'interior');assert.equal(t.development.examples[0].balanced_midrank,t.development.examples[1].balanced_midrank);
 assert.ok(t.boundary.examples.every(e=>!['from','target','missing','nearest'].includes(e.id)));
 const auto=discoverBridgeLandscape({...job,toId:undefined},read);assert.ok(auto);assert.equal(auto.targets[0].id,'nearest');assert.equal(auto.targets[0].kind,'closest_opening');assert.equal(auto.targets[1].id,'target');assert.equal(auto.targets[1].kind,'median_opening_affinity');
 const one=discoverBridgeLandscape({...job,ids:['bridge']},read);assert.ok(one);assert.equal(one.targets[0].boundary.examples[0].balanced_midrank,null);
 assert.throws(()=>discoverBridgeLandscape({...job,ids:['bridge','bridge']},read));assert.throws(()=>discoverBridgeLandscape({...job,toId:'bridge'},read));assert.equal(discoverBridgeLandscape({...job,toId:'unknown'},read),null);
});
test('28,172 candidate IDs evaluated without truncation, output bounded',()=>{
 const ids=Array.from({length:28172},(_,i)=>`t${i}`);let calls=0;
 const r=discoverBridgeLandscape({...job,ids},id=>{if(id.startsWith('t')&&id!=='target'){calls++;return read('bridge');}return read(id);});
 assert.ok(r);assert.equal(calls,28172);assert.equal(r.covered,28172);assert.equal(r.targets[0].boundary.observed,28172);assert.equal(r.targets[0].development.observed,28172);assert.ok(JSON.stringify(r).length<4000);
});
test('real SQLite admission uses generation token, complete stored windows, and live mirror',()=>{
 const db=new DatabaseSync(':memory:');
 const wrapper={prepare:s=>db.prepare(s),transaction:fn=>()=>{db.exec('BEGIN');try{const v=fn();db.exec('COMMIT');return v;}catch(e){db.exec('ROLLBACK');throw e;}}};
 try{
  db.exec(`CREATE TABLE clap2_activation(singleton,generation_id,activation_token); CREATE TABLE clap2_generation(singleton,generation_id,manifest_json,provenance_json);CREATE TABLE tracks(id TEXT PRIMARY KEY);CREATE TABLE clap2_recordings(id,library,historical_state,source_device_id,source_file_id,source_size_bytes,source_mtime_ns,source_frames,sample_rate_hz,source_channels,identity_f32le);CREATE TABLE clap2_windows(id,ordinal,start_frame,end_frame,raw_norm,rms_linear,vector_f32le);`);
  db.prepare('INSERT INTO clap2_activation VALUES(1,?,?)').run(CLAP2_ID,'token');
  db.prepare('INSERT INTO clap2_generation VALUES(1,?,?,?)').run(CLAP2_ID,JSON.stringify({model:{repo:'laion/clap2-medium-audioxl-s1B',revision:'8e299e83c08a291711490105e82a345abadb5cdb',checkpoint_sha256:'126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',dimension:640,dtype:'float32'}}),JSON.stringify({layout_version:1,vector_encoding:'float32-little-endian',status:'inactive-staging-only'}));
  const r=db.prepare('INSERT INTO clap2_recordings VALUES(?,?,?,?,?,?,?,?,?,?,?)'), w=db.prepare('INSERT INTO clap2_windows VALUES(?,?,?,?,?,?,?)');
  for(const f of fixtures){db.prepare('INSERT INTO tracks VALUES(?)').run(f.recording.id);r.run(...Object.values(f.recording));for(const x of f.windows)w.run(f.recording.id,...Object.values(x));}
  const request={...job,generation:CLAP2_ID,activationToken:'token'};
  assert.equal(queryBridgeLandscape(wrapper,request).targets[0].boundary.examples[0].id,'bridge');
  db.prepare('DELETE FROM tracks WHERE id=?').run('bridge');assert.ok(queryBridgeLandscape(wrapper,request).targets[0].boundary.examples.every(x=>x.id!=='bridge'));
  db.prepare('DELETE FROM clap2_windows WHERE id=? AND ordinal=4').run('target');assert.equal(queryBridgeLandscape(wrapper,request),null);
  assert.throws(()=>queryBridgeLandscape(wrapper,{...request,activationToken:'stale'}),/inactive generation/);
 }finally{db.close();}
});

test('runtime rechecks binding and scope, and removes private IDs from prompt',async()=>{
 const result=discoverBridgeLandscape(job,read);assert.ok(result);
 const binding=(token='one')=>({generation:CLAP2_ID,path:'/private/db',token,activationToken:token});
 const fake=async()=>result;
 assert.equal(await readClap2Bridges(job,()=>null,fake),null);
 assert.ok(await readClap2Bridges(job,()=>binding(),fake));
 let n=0;assert.equal(await readClap2Bridges(job,()=>binding(++n===1?'one':'two'),fake),null);
 const projected=projectBridgeLandscape(result);assert.ok(projected.targets.every(t=>!('id' in t)&&t.boundary.examples.every(e=>!('id' in e))&&t.development.examples.every(e=>!('id' in e))));
 const corrupt=structuredClone(result);corrupt.targets[0].boundary.examples[0].id='not-in-cohort';
 assert.equal(await readClap2Bridges(job,()=>binding(),async()=>corrupt),null);
});
