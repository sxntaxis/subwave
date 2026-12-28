import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBoundWaypoints, journeyBinding, searchJourneyWaypoint, validJourneyWaypoint } from '../src/music/journey-binding.js';
const legacy=journeyBinding({kind:'legacy',token:'legacy',dimension:512},'db1')!;
const clap2=journeyBinding({kind:'clap2',token:'active1',dimension:640},'db1')!;
const basis=(n:number,i:number)=>Array.from({length:n},(_,j)=>i===j?1:0);
test('legacy and CLAP2 trajectories preserve space, unit norms, and destination',()=>{
  for(const binding of [legacy,clap2]) {
    const a=basis(binding.dimension,0), b=basis(binding.dimension,1);
    const points=buildBoundWaypoints(binding,a,b,3)!;
    assert.equal(points.length,3);
    assert.ok(points.every(p=>validJourneyWaypoint(p,binding)));
    assert.ok(Math.abs(points[0].values[0]-Math.cos(Math.PI/6))<1e-12);
    assert.deepEqual(points[2].values,b);
  }
});
test('antipodal paths remain normalized, invalid or identical endpoints are rejected',()=>{
  const a=basis(640,0), b=a.map(x=>-x);
  assert.ok(buildBoundWaypoints(clap2,a,b,2)!.every(p=>validJourneyWaypoint(p,clap2)));
  assert.equal(buildBoundWaypoints(clap2,a,a,3),null);
  assert.equal(buildBoundWaypoints(clap2,a,basis(512,1),3),null);
  assert.equal(buildBoundWaypoints(clap2,a,a.map(()=>0),3),null);
  assert.equal(buildBoundWaypoints(clap2,a,b,Infinity),null);
  assert.equal(buildBoundWaypoints(clap2,a,b,99)!.length,8);
});
test('generation, mutation token and DB incarnation are all admission fences',async()=>{
  const w=buildBoundWaypoints(clap2,basis(640,0),basis(640,1),2)![0];
  let calls=0;
  for(const active of [legacy,{...clap2,token:'active2'},{...clap2,nonce:'db2'},null]) {
    assert.deepEqual(await searchJourneyWaypoint(w,()=>active,async()=>{calls++;return ['hit']}),[]);
  }
  assert.equal(calls,0);
  assert.deepEqual(await searchJourneyWaypoint(w,()=>clap2,async()=>{calls++;return ['hit']}),['hit']);
  assert.equal(calls,1);
});
test('stale asynchronous results are discarded even if the worker completed',async()=>{
  const w=buildBoundWaypoints(clap2,basis(640,0),basis(640,1),2)![0];
  let active=clap2;
  const hits=await searchJourneyWaypoint(w,()=>active,async()=>{active={...clap2,token:'new'};return ['stale']});
  assert.deepEqual(hits,[]);
});
test('invalid generation selector or malformed vector never reaches a search',async()=>{
  assert.equal(journeyBinding({kind:'unavailable',token:null,dimension:0},'db1'),null);
  assert.equal(journeyBinding({kind:'clap2',token:'active',dimension:512},'db1'),null);
  for(const values of [basis(512,0),basis(640,0).map(x=>x*2),basis(640,0).map(()=>NaN)]) {
    assert.deepEqual(await searchJourneyWaypoint({binding:clap2,values},()=>clap2,async()=>{throw Error('unexpected search')}),[]);
  }
});
