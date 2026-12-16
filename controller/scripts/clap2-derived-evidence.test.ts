import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import { scoreClap2Moods, clap2MoodHash, acousticMapSpace } from '../src/music/clap2-derived-evidence.js';
function vector(i:number) {const v=new Float32Array(640);v[i]=1;return v;}
const queries=[0,1].map(i=>({generation:CLAP2_GENERATION,values:vector(i)}));
const rows=Array.from({length:200},(_,i)=>({id:String(i),vector:vector(i%2)}));
test('calibrates the entire same-generation cohort and retains signed scores',()=>{
  const result=scoreClap2Moods(rows,['a','b'],queries);
  assert.equal(result.calibrated,true);assert.equal(result.rows.length,200);
  assert.deepEqual(result.rows[0].moods,['a']);assert.deepEqual(result.rows[1].moods,['b']);
  assert.equal(result.rows[0].scores.a,1);assert.equal(result.rows[0].scores.b,0);
  const negative=vector(0);negative[0]=-1;
  assert.equal(scoreClap2Moods([{id:'negative',vector:negative}],['a','b'],queries).rows[0].scores.a,-1);
});
test('thin evidence does not manufacture calibrated labels',()=>{
  const result=scoreClap2Moods(rows.slice(0,199),['a','b'],queries);
  assert.equal(result.calibrated,false);assert.ok(result.rows.every(r=>r.moods.length===0));
});
test('rejects duplicate, malformed and cross-generation vectors',()=>{
  assert.throws(()=>scoreClap2Moods(rows,['a','a'],queries));
  assert.throws(()=>scoreClap2Moods(rows,['a','b'],[{...queries[0],generation:'legacy'},queries[1]]));
  assert.throws(()=>scoreClap2Moods([rows[0],rows[0]],['a','b'],queries));
  assert.throws(()=>scoreClap2Moods([{id:'a',vector:new Float32Array(512)}],['a','b'],queries));
});
test('calibration stamp binds generation, vocabulary, revision and calibration state',()=>{
  assert.notEqual(clap2MoodHash('a','1',true),clap2MoodHash('a','2',true));
  assert.notEqual(clap2MoodHash('a','1',true),clap2MoodHash('b','1',true));
  assert.notEqual(clap2MoodHash('a','1',true),clap2MoodHash('a','1',false));
  assert.equal(acousticMapSpace('legacy'),'audio');assert.notEqual(acousticMapSpace('clap2'),'audio');
});
test('constant prompt affinities do not manufacture labels',()=>{
  const result=scoreClap2Moods(rows.map(r=>({...r,vector:vector(0)})),['a','b'],queries);
  assert.equal(result.calibrated,false);assert.ok(result.rows.every(r=>r.moods.length===0));
});
