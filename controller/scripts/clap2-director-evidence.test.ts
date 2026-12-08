import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import type { FinalistSnapshot } from '../src/music/clap2-finalist-evidence.js';
import { projectDirectorClap2, readDirectorClap2, sameClap2Binding } from '../src/music/clap2-director-evidence.js';
const blob = (axis: number) => { const b = Buffer.alloc(2560); b.writeFloatLE(1,axis*4); return b; };
const header = { generation_id: CLAP2_GENERATION, manifest_json: JSON.stringify({model:{repo:'laion/clap2-medium-audioxl-s1B',revision:'8e299e83c08a291711490105e82a345abadb5cdb',checkpoint_sha256:'126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',dimension:640,dtype:'float32'}}), provenance_json:JSON.stringify({layout_version:1,vector_encoding:'float32-little-endian',status:'inactive-staging-only'}) };
function row(id:string, axes:number[], identity:number): FinalistSnapshot['rows'][number] {
  return {id,recording:{id,library:'PRIVATE_LIBRARY',historical_state:'complete',source_device_id:'1',source_file_id:'2',source_size_bytes:'3',source_mtime_ns:'4',source_frames:1000,sample_rate_hz:10,source_channels:2,identity_f32le:blob(identity)},windows:[0,150,450,750,900].map((start,ordinal)=>({ordinal,start_frame:start,end_frame:start+100,raw_norm:1,rms_linear:ordinal/10,vector_f32le:blob(axes[ordinal])}))};
}
const a=row('PRIVATE_A',[0,0,0,0,1],0), b=row('PRIVATE_B',[1,2,2,2,2],2), c=row('PRIVATE_C',[2,3,3,3,3],0);
const snap=(rows:FinalistSnapshot['rows']):FinalistSnapshot=>({generation:CLAP2_GENERATION,header,rows});
const h=[{ref:'H1',id:b.id,at:'2026-11-27T06:10:00Z'},{ref:'H2',id:a.id,at:'2026-11-27T06:00:00Z'}];
const cs=[{ref:'C1',id:c.id}];
const binding=(token='one')=>({path:'/private/test.db',generation:CLAP2_GENERATION,activationToken:token,token:JSON.stringify(['nonce',token])});
test('ordered recorded starts and catalogue preview are distinct; exact reference projection',()=>{
  const p=projectDirectorClap2(snap([b,a,c]),h,cs)!;
  assert.deepEqual(p.adjacent_recorded_start_pairs,[{from_ref:'H2',to_ref:'H1',identity_cosine:0,finish_to_start_cosine:1}]);
  assert.deepEqual(p.catalogue[0].sampled_pair,{identity_cosine:0,finish_to_start_cosine:1});
  assert.deepEqual(p.history.map(x=>x.ref),['H1','H2']); assert.equal(p.catalogue[0].latest_history_ref,'H1');
  assert.equal(p.history[0].sampled_development?.sampled_frames,500);
  assert.equal(p.history[0].sampled_development?.nonoverlapping_pair_cosines.length,10);
  const wire=JSON.stringify(p); for(const secret of ['PRIVATE_A','PRIVATE_B','PRIVATE_C','PRIVATE_LIBRARY','source_file_id','vector_f32le']) assert.ok(!wire.includes(secret));
});
test('unknown start is not skipped to invent adjacency or a candidate predecessor',()=>{
  const hs=[{ref:'H1',id:null,at:'2026-11-27T06:20:00Z'},...h.map((x,i)=>({...x,ref:`H${i+2}`}))];
  const p=projectDirectorClap2(snap([b,a,c]),hs,cs)!;
  assert.deepEqual(p.adjacent_recorded_start_pairs,[{from_ref:'H3',to_ref:'H2',identity_cosine:0,finish_to_start_cosine:1}]);
  assert.equal(p.catalogue[0].sampled_pair,null); assert.equal(p.catalogue[0].latest_history_ref,null);
});
test('missing rows and repeated or out-of-order starts never fabricate pair evidence',()=>{
  const missing=projectDirectorClap2(snap([{id:b.id,windows:[]},a,c]),h,cs)!;
  assert.equal(missing.history[0].status,'unknown'); assert.deepEqual(missing.adjacent_recorded_start_pairs,[]); assert.equal(missing.catalogue[0].sampled_pair,null);
  const repeat=projectDirectorClap2(snap([b,c]),[h[0],{...h[1],id:b.id}],cs)!;
  assert.deepEqual(repeat.adjacent_recorded_start_pairs,[]); assert.equal(repeat.history.length,2);
  const reversed=projectDirectorClap2(snap([b,a,c]),[h[0],{...h[1],at:'2026-11-27T06:30:00Z'}],cs)!;
  assert.deepEqual(reversed.adjacent_recorded_start_pairs,[]);
});
test('incompatible generation, row order or references fail closed',()=>{
  assert.equal(projectDirectorClap2({...snap([b,a,c]),generation:'legacy'},h,cs),null);
  assert.equal(projectDirectorClap2(snap([a,b,c]),h,cs),null);
  assert.equal(projectDirectorClap2(snap([b,a,c]),h,[{...cs[0],ref:'C2'}]),null);
  assert.throws(()=>projectDirectorClap2({...snap([b,a,c]),header:{...header,manifest_json:'{}'}},h,cs));
});
test('one bounded read, deduplicated by track id without deduplicating airings; activation fence',async()=>{
  let reads=0;
  const query=async (_:ReturnType<typeof binding>,ids:string[],timeout:number)=>{reads++;assert.deepEqual(ids,[b.id,a.id,c.id]);assert.equal(timeout,1500);return snap([b,a,c]);};
  const preview=[...cs,{ref:'C2',id:a.id}];
  assert.equal(await readDirectorClap2(h,preview,()=>null,query),null);assert.equal(reads,0);
  const result=await readDirectorClap2(h,preview,()=>binding(),query); assert.equal(result?.evidence.catalogue.length,2); assert.equal(reads,1);
  let calls=0; assert.equal(await readDirectorClap2(h,preview,()=>binding(++calls===1?'old':'new'),query),null);
  assert.equal(reads,2); assert.equal(sameClap2Binding(binding(),{...binding(),activationToken:'different'}),false);
});
test('bounded 24-id cohort, worker errors and missing activation do not escape',async()=>{
  const hs=Array.from({length:12},(_,i)=>({ref:`H${i+1}`,id:`h${i}`,at:new Date(10000-i).toISOString()}));
  const candidates=Array.from({length:12},(_,i)=>({ref:`C${i+1}`,id:`c${i}`}));
  const result=await readDirectorClap2(hs,candidates,()=>binding(),async(_,ids)=>{assert.equal(ids.length,24);return snap(ids.map(id=>({id,windows:[]})));});
  assert.equal(result?.evidence.history.length,12); assert.equal(result?.evidence.catalogue.length,12);
  assert.equal(await readDirectorClap2(hs,[...candidates,{ref:'C13',id:'extra'}],()=>binding(),async()=>{throw new Error('must not run');}),null);
  assert.equal(await readDirectorClap2(h,cs,()=>binding(),async()=>{throw new Error('worker error');}),null);
});
