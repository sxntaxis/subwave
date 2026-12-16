import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { inspectAtlasConcepts,queryAtlasConcepts } from '../src/music/library-db/clap2-atlas-query.mjs';
import { CLAP2_ID } from '../src/music/library-db/acoustic-generation.mjs';
import { createDirectorDiscovery } from '../src/music/clap2-director-discovery.js';
const concepts=[{id:'a',label:'warm',axis:'texture',kind:'caption_attribute',scope:'texture',baseline_count:1},
{id:'b',label:'jazz',axis:'genre',kind:'published_tag',scope:'genre',baseline_count:1},
{id:'c',label:'warm drums',axis:'rhythm',kind:'caption_attribute',scope:'rhythm',baseline_count:1}];
const binding={generation:CLAP2_ID,path:'/private/db',token:'one',activationToken:'one'};
test('actual joint tail counts, covered denominator and missing evidence',()=>{
 const result=inspectAtlasConcepts(['x','y','z','missing'],['warm','b'],concepts,10,id=>id==='missing'?null:Uint8Array.of(id==='x'?3:id==='y'?1:2));
 assert.equal(result.status,'available');assert.equal(result.recordings,4);assert.equal(result.covered,3);assert.equal(result.missing_or_changed,1);assert.equal(result.intersection_count,1);assert.equal(result.intersection_fraction,.3333);assert.deepEqual(result.concepts?.map(c=>c.tail_count),[2,2]);
 const none=inspectAtlasConcepts(['x'],['a'],concepts,10,()=>null);assert.equal(none.intersection_fraction,null);
 assert.throws(()=>inspectAtlasConcepts(['x','x'],['a'],concepts,10,()=>null));
});
test('unresolved vocabulary returns choices, not arbitrary concept selection or zero matches',()=>{
 const result=inspectAtlasConcepts(['x'],['drum','nonexistent'],concepts,10,()=>{throw Error('must not read');});
 assert.equal(result.status,'resolve_concepts');assert.equal(result.unresolved?.[0].choices[0].id,'c');assert.equal(result.unresolved?.[1].total_matches,0);
 const ambiguous=inspectAtlasConcepts(['x'],['warm'],[...concepts,{...concepts[0],id:'d'}],10,()=>null);assert.equal(ambiguous.unresolved?.[0].total_matches,2);
});
function makeConceptReply(job:Record<string,unknown>){return {status:'available',generation:CLAP2_ID,scope:job.scope,recordings:(job.ids as string[]).length,covered:1,missing_or_changed:0,intersection_count:1,intersection_fraction:1,concepts:[]};}
test('scope snapshot is copied, model never supplies IDs; only two reads per decision',async()=>{
 const ids=['x'];let calls=0;
 const s=createDirectorDiscovery({binding,currentBinding:()=>binding,scopes:{currentDiscovery:ids},indexPath:'/private/atlas',deadlineAt:Date.now()+60000,read:async(kind,job)=>{calls++;assert.equal(kind,'concepts');assert.deepEqual(job.ids,['x']);assert.equal(job.activationToken,'one');return makeConceptReply(job);}});
 ids.push('outside');assert.equal((await s.concepts('upcoming',['a'])).status,'unavailable');assert.equal((await s.concepts('currentDiscovery',['a'])).status,'available');assert.equal((await s.concepts('currentDiscovery',['b'])).status,'available');assert.equal((await s.concepts('currentDiscovery',['c'])).status,'unavailable');assert.equal(calls,2);s.close();
});
test('generation fence rejects late reply; cancellation and parallel admission fail closed',async()=>{
 let current=binding;let release:((x:unknown)=>void)|undefined;let observed:AbortSignal|undefined;
 const s=createDirectorDiscovery({binding,currentBinding:()=>current,scopes:{currentDiscovery:['x']},indexPath:'/private/atlas',deadlineAt:Date.now()+60000,read:async(_kind,job,signal)=>{observed=signal;return new Promise(resolve=>{release=()=>resolve(makeConceptReply(job));signal.addEventListener('abort',()=>resolve(null),{once:true});});}});
 const first=s.concepts('currentDiscovery',['a']);assert.equal((await s.concepts('currentDiscovery',['b'])).status,'unavailable');current={...binding,token:'two'};release?.(null);assert.equal((await first).status,'unavailable');
 current=binding;const second=s.concepts('currentDiscovery',['a']);s.close();assert.ok(observed?.aborted);assert.equal((await second).status,'unavailable');
});
test('bridge tool fences scope and strips actual recording identities',async()=>{
 const summary={observed:1,examples:[{id:'bridge',from_cosine:.6,to_cosine:.7}]};
 const result={generation:CLAP2_ID,recordings:1,target_recordings:1,targets:[{id:'target',boundary:summary,development:summary}]};
 let reply=result;
 const s=createDirectorDiscovery({binding,currentBinding:()=>binding,scopes:{currentDiscovery:['bridge'],upcoming:['target']},predecessorId:'predecessor',deadlineAt:Date.now()+60000,read:async(kind,job)=>{assert.equal(kind,'bridges');assert.deepEqual(job.ids,['bridge']);assert.deepEqual(job.targetIds,['target']);assert.equal(job.fromId,'predecessor');return reply;}});
 const r=await s.bridges('upcoming');assert.equal(r.status,'available');assert.ok(!JSON.stringify(r).includes('"id"'));reply={...result,targets:[{...result.targets[0],id:'outside'}]};assert.equal((await s.bridges('upcoming')).status,'unavailable');
});
test('actual Atlas frozen index supports full-cohort concept intersections',{skip:!process.env.ATLAS_TEST_LIVE||!process.env.ATLAS_TEST_INDEX},()=>{
 const db=new DatabaseSync(process.env.ATLAS_TEST_LIVE!),index=new DatabaseSync(process.env.ATLAS_TEST_INDEX!,{readOnly:true});
 const wrapper={prepare:(s:string)=>db.prepare(s),transaction:(fn:()=>unknown)=>()=>{db.exec('BEGIN');try{const v=fn();db.exec('COMMIT');return v;}catch(e){db.exec('ROLLBACK');throw e;}}};
 try{
  const ids=db.prepare('SELECT id FROM tracks ORDER BY id').all().map(x=>x.id), terms=index.prepare('SELECT id FROM atlas_concepts ORDER BY ordinal LIMIT 2').all().map(x=>x.id);
  const job={generation:CLAP2_ID,activationToken:'fixture',scope:'configured',ids,terms};
  const r=queryAtlasConcepts(wrapper,index,job);
  assert.equal(r.status,'available');
  // The full release mirror includes 46 historically unavailable recordings.
  // They remain in scope but must never contribute to the affinity denominator.
  assert.equal(ids.length,28172);
  assert.equal(r.recordings,28172);
  assert.equal(r.covered,28126);
  assert.equal(r.missing_or_changed,46);
  assert.equal(r.recordings,r.covered+r.missing_or_changed);
  assert.deepEqual(r.concepts?.map(c=>c.tail_count),[2813,2813]);
  assert.equal(r.intersection_count,1873);
  assert.equal(r.intersection_fraction,0.0666);
  assert.throws(()=>queryAtlasConcepts(wrapper,index,{...job,activationToken:'wrong'}));
 }finally{db.close();index.close();}
});
