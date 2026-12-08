import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLAP2_ROLES, validTemporalRecording, identityCosine, endpointCosine,
  windowAffinities, sampledCoverage, orderedMatch, type TemporalRecording } from '../src/music/clap2-temporal.js';
const g = 'fixture-generation';
function unit(i: number, sign = 1) { const v = new Float32Array(640); v[i] = sign; return v; }
const q = (i: number) => ({ generation: g, values: unit(i) });
function rec(id: string, dims: number[], short = false): TemporalRecording {
  const starts = short ? [0,0,0,0,0] : [0,150,450,750,900];
  return { id, generation:g, sourceFrames:short ? 50 : 1000, sampleRateHz:10, sourceChannels:2,
    windows: CLAP2_ROLES.map((role,i) => ({ role, startFrame:starts[i], endFrame:starts[i]+(short ? 50:100),
      vector:unit(dims[i]), rawNorm:2, rmsLinear:0.1 })) };
}
test('identity is same-generation signed cosine, not probability', () => {
  assert.equal(identityCosine(q(0), {generation:g,values:unit(0,-1)},g), -1);
  assert.equal(identityCosine(q(0),q(1),g),0);
  assert.equal(identityCosine(q(0),q(0),'different'),null);
  assert.equal(identityCosine(q(0),{generation:g,values:new Float32Array(512)},g),null);
});
test('endpoint is outgoing finish versus incoming start, not interior or reverse', () => {
  const a=rec('a',[0,0,0,0,1]), b=rec('b',[1,2,2,2,2]);
  assert.equal(endpointCosine(a,b,g),1); assert.equal(endpointCosine(b,a,g),0);
  assert.equal(endpointCosine(a,b,'different'),null);
});
test('ordered evidence distinguishes reversed and nonoverlap matches', () => {
  const a=rec('a',[0,0,0,1,1]);
  assert.equal(orderedMatch(a,q(0),q(1),g)?.bottleneckCosine,1);
  assert.equal(orderedMatch(a,q(1),q(0),g)?.bottleneckCosine,0);
  assert.equal(orderedMatch(rec('short',[0,0,0,0,0],true),q(0),q(0),g),null);
});
test('coverage counts union and distinct intervals, not five independent short windows', () => {
  assert.deepEqual(sampledCoverage(rec('short',[0,0,0,0,0],true),q(0),g),
    {peakCosine:1,floorCosine:1,distinctIntervals:1,sampledFrames:50,sourceFrames:50});
  assert.deepEqual(sampledCoverage(rec('long',[0,1,0,1,0]),q(0),g),
    {peakCosine:1,floorCosine:0,distinctIntervals:5,sampledFrames:500,sourceFrames:1000});
});
test('role, frame policy, nonfinite, bad norm and mixed query generation fail closed', () => {
  const a=rec('a',[0,1,2,3,4]);
  assert.ok(validTemporalRecording(a,g));
  assert.equal(windowAffinities(a,{...q(0),generation:'legacy'},g),null);
  assert.equal(validTemporalRecording({...a,windows:[...a.windows].reverse()},g),false);
  assert.equal(validTemporalRecording({...a,windows:a.windows.map((w,i)=>i===0?{...w,endFrame:99}:w)},g),false);
  const broken=unit(0);broken[1]=NaN;
  assert.equal(windowAffinities(a,{generation:g,values:broken},g),null);
  assert.equal(windowAffinities(a,{generation:g,values:new Float32Array(640)},g),null);
});
test('ties-to-even frame policy and overlapping coverage', () => {
  const a=rec('a',[0,0,0,0,0]);
  const starts=[0,0,50,101,101]; // middle = roundEven(50.5)
  const r={...a,sourceFrames:201,windows:a.windows.map((w,i)=>({...w,startFrame:starts[i],endFrame:starts[i]+100}))};
  assert.ok(validTemporalRecording(r,g));
  assert.equal(sampledCoverage(r,q(0),g)?.sampledFrames,201);
  assert.equal(sampledCoverage(r,q(0),g)?.distinctIntervals,3);
});
