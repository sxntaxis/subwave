import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeAtlasScopes,queryAtlasLandscape } from '../src/music/library-db/clap2-atlas-query.mjs';
import { CLAP2_ID } from '../src/music/library-db/acoustic-generation.mjs';
import { DatabaseSync } from 'node:sqlite';
const concepts=[{id:'a',label:'a',axis:'rhythm',kind:'caption_attribute',scope:'rhythm',variant_count:2,baseline_count:1},
{id:'b',label:'b',axis:'rhythm',kind:'caption_attribute',scope:'rhythm',variant_count:1,baseline_count:1},
{id:'c',label:'c',axis:'rhythm',kind:'caption_attribute',scope:'rhythm',variant_count:1,baseline_count:1}];
test('all cohorts share union reads; missing is not negative; axes bounded',()=>{
 let reads=0;const result=summarizeAtlasScopes({configured:['a','b','missing'],currentDiscovery:['b'],upcoming:['missing']},concepts,10,id=>{reads++;return id==='missing'?null:Uint8Array.of(7);});
 assert.equal(reads,3);assert.equal(result.configured.covered,2);assert.equal(result.configured.missing_or_changed,1);
 assert.equal(result.configured.enriched_axes.rhythm.length,2);assert.equal(result.currentDiscovery.enriched_axes.rhythm[0].tail_fraction,1);assert.deepEqual(result.upcoming.enriched_axes,{});
});
test('invalid scope or duplicate rejected; corrupt padding is uncovered',()=>{
 assert.throws(()=>summarizeAtlasScopes({configured:['a','a']},concepts,10,()=>null));
 assert.throws(()=>summarizeAtlasScopes({other:['a']},concepts,10,()=>null));
 assert.equal(summarizeAtlasScopes({configured:['a']},concepts,10,()=>Uint8Array.of(128)).configured.covered,0);
});
test('catalogue baseline has no positive enrichment when reproduced',()=>{
 const r=summarizeAtlasScopes({configured:Array.from({length:10},(_,i)=>String(i))},concepts,10,id=>Uint8Array.of(id==='0'?7:0));
 assert.deepEqual(r.configured.enriched_axes,{});
});
// Explicit scratch fixture generated from validated identity archive. No native
// sqlite-vec dependency is needed here; production worker still uses better-sqlite3.
test('real frozen Atlas index and exact identity cohort readback',{skip:!process.env.ATLAS_TEST_LIVE||!process.env.ATLAS_TEST_INDEX},()=>{
 const db=new DatabaseSync(process.env.ATLAS_TEST_LIVE),index=new DatabaseSync(process.env.ATLAS_TEST_INDEX,{readOnly:true});
 // Nested read savepoints preserve the query transaction contract while the
 // enclosing mutation fixture is always rolled back, even on assertion failure.
 const wrapper={prepare:s=>db.prepare(s),transaction:fn=>()=>{db.exec('SAVEPOINT atlas_read');try{const value=fn();db.exec('RELEASE atlas_read');return value;}catch(e){db.exec('ROLLBACK TO atlas_read; RELEASE atlas_read');throw e;}}};
 try{
  const ids=db.prepare('SELECT id FROM tracks ORDER BY id').all().map(x=>x.id);
  const job={generation:CLAP2_ID,activationToken:'fixture',scopes:{configured:ids,currentDiscovery:ids.slice(0,100)}};
  const result=queryAtlasLandscape(wrapper,index,job);
  assert.equal(result.scopes.configured.covered,28126);assert.deepEqual(result.scopes.configured.enriched_axes,{});
  assert.equal(result.scopes.currentDiscovery.covered,100);
  db.exec('SAVEPOINT atlas_mutation');
  try{
   assert.equal(db.prepare('UPDATE clap2_recordings SET identity_f32le=zeroblob(2560) WHERE id=?').run(ids[0]).changes,1);
   const stale=queryAtlasLandscape(wrapper,index,{...job,scopes:{currentDiscovery:ids.slice(0,2)}});
   assert.equal(stale.scopes.currentDiscovery.covered,1);assert.equal(stale.scopes.currentDiscovery.missing_or_changed,1);
   assert.throws(()=>queryAtlasLandscape(wrapper,index,{...job,activationToken:'stale'}));
  }finally{db.exec('ROLLBACK TO atlas_mutation; RELEASE atlas_mutation');}
  const restored=queryAtlasLandscape(wrapper,index,{...job,scopes:{currentDiscovery:ids.slice(0,2)}});
  assert.equal(restored.scopes.currentDiscovery.covered,2);assert.equal(restored.scopes.currentDiscovery.missing_or_changed,0);
 }finally{db.close();index.close();}
});
