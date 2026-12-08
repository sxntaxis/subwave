import {test} from 'node:test';
import assert from 'node:assert/strict';
import {decodeLandscapeRecording,summarizeAcousticCohort,queryAcousticLandscape} from '../src/music/library-db/clap2-landscape-query.mjs';
import {decodeStoredClap2Evidence,CLAP2_GENERATION} from '../src/music/clap2-generation-store.js';
import {sampledClap2Development} from '../src/music/clap2-finalist-evidence.js';
import {readClap2CatalogueLandscape} from '../src/music/clap2-catalogue-landscape.js';
const blob=(axis:number,sign=1)=>{const b=Buffer.alloc(2560);b.writeFloatLE(sign,axis*4);return b;};
function row(id:string,axes:number[],short=false){
  const recording={id,library:'private',historical_state:'complete',source_device_id:'1',source_file_id:'2',source_size_bytes:'3',source_mtime_ns:'4',source_frames:short?80:1000,sample_rate_hz:10,source_channels:2,identity_f32le:blob(axes[2])};
  const windows=(short?[0,0,0,0,0]:[0,150,450,750,900]).map((start,ordinal)=>({ordinal,start_frame:start,end_frame:start+(short?80:100),raw_norm:1,rms_linear:.1,vector_f32le:blob(axes[ordinal])}));
  return {recording,windows};
}
const a=row('a',[0,0,0,0,1]),b=row('b',[1,2,2,2,2]),short=row('s',[0,0,0,0,0],true);
const records=new Map([['a',a],['b',b],['s',short]]);
const read=(id:string)=>{const r=records.get(id);return decodeLandscapeRecording(id,r?.recording,r?.windows??[]);};
const binding=(token='one')=>({path:'/private/db',generation:CLAP2_GENERATION,activationToken:token,token});
test('full cohort, ordered predecessor and within-track metrics retain distinct meanings',()=>{
  const summary=summarizeAcousticCohort(['a','b','s','missing'],read,'a');
  assert.deepEqual(summary.coverage,{available:3,historical_unavailable:0,unknown:1,invalid:0});
  assert.equal(summary.distributions.sampled_fraction.median,.5);
  assert.equal(summary.available_without_nonoverlap,1);
  assert.equal(summary.distributions.mean_nonoverlap_cosine.covered,2);
  assert.equal(summary.distributions.mean_nonoverlap_cosine.median,.6);
  assert.equal(summary.distributions.start_finish_nonoverlap_cosine.median,0);
  assert.equal(summary.distributions.predecessor_finish_start_cosine.covered,2);
  assert.equal(summary.distributions.predecessor_finish_start_cosine.max,1);
  assert.equal(summary.distributions.predecessor_identity_cosine.max,1);
  assert.ok(!JSON.stringify(summary).includes('source_file_id'));
});
test('worker decoder agrees with existing reader for valid, short, malformed and missing evidence',()=>{
  for(const r of [a,b,short,{...a,windows:a.windows.slice(1)},{...a,windows:a.windows.map((w,i)=>i===0?{...w,start_frame:1}:w)},{...a,recording:{...a.recording,identity_f32le:Buffer.alloc(2560)}}]){
    const normal=decodeStoredClap2Evidence(r.recording.id,r.recording,r.windows);
    const worker=decodeLandscapeRecording(r.recording.id,r.recording,r.windows);
    assert.equal(worker.status,normal.status);
    if(normal.status==='available'){
      const actual=sampledClap2Development(normal.temporal);
      const sum=summarizeAcousticCohort([r.recording.id],()=>worker);
      assert.equal(sum.distributions.sampled_fraction.median,actual.sampled_frames/actual.source_frames);
      const mean=actual.nonoverlapping_pair_cosines.reduce((v,p)=>v+p.cosine,0)/actual.nonoverlapping_pair_cosines.length;
      assert.equal(sum.distributions.mean_nonoverlap_cosine.median,Number.isFinite(mean)?mean:null);
    }
  }
  assert.equal(decodeLandscapeRecording('a',undefined,[]).status,'unknown');
  assert.equal(decodeLandscapeRecording('a',{...a.recording,historical_state:'unreadable',identity_f32le:null},[]).status,'historical_unavailable');
});
test('whole 28,172-ID cohort, no top-N truncation or raw recording payload',()=>{
  const decoded=read('a'),ids=Array.from({length:28172},(_,i)=>`private-record-${i}`);let reads=0;
  const sum=summarizeAcousticCohort(ids,()=>{reads++;return decoded;});
  assert.equal(reads,ids.length);assert.equal(sum.coverage.available,ids.length);assert.equal(sum.distributions.mean_nonoverlap_cosine.covered,ids.length);
  assert.ok(JSON.stringify(sum).length<3000);assert.ok(!JSON.stringify(sum).includes('private-record'));
});
test('no inferred predecessor, no result when generation or count changes',async()=>{
  const ids=['a','b','s'],summary=summarizeAcousticCohort(ids,read);
  assert.equal(summary.predecessor_status,'not_supplied');assert.equal(summary.distributions.predecessor_identity_cosine.covered,0);
  let calls=0;
  const query=async()=>{calls++;return summary;};
  assert.equal(await readClap2CatalogueLandscape(ids,null,()=>null,query),null);assert.equal(calls,0);
  assert.equal((await readClap2CatalogueLandscape(ids,null,()=>binding(),query))?.summary.recordings,3);
  let n=0;assert.equal(await readClap2CatalogueLandscape(ids,null,()=>binding(++n===1?'old':'new'),query),null);
  assert.equal(await readClap2CatalogueLandscape(['a'],null,()=>binding(),query),null);
  assert.equal(await readClap2CatalogueLandscape(ids,null,()=>binding(),async()=>null),null);
});
test('query refuses duplicate or invalid IDs and unavailable activation before touching rows',()=>{
  const db={transaction(fn:()=>unknown){return fn;},prepare(){return {get:()=>undefined};}};
  const job={ids:['a','a'],predecessorId:null,generation:CLAP2_GENERATION,activationToken:'one'};
  assert.throws(()=>queryAcousticLandscape(db,job),/invalid cohort/);
  assert.throws(()=>queryAcousticLandscape(db,{...job,ids:['a']}),/inactive generation/);
});
