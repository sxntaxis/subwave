import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyContinuityAxes, metadataContinuity, rankContinuity, CONTINUITY_SLATE_SIZE,
  CONTINUITY_DETAIL_SIZE, type ContinuityRow, type ContinuityAxes } from '../src/music/continuity-rank.js';
const row = (id: string, axes: Partial<ContinuityAxes> = {}, freshness = 0): ContinuityRow<string> =>
  ({ id, item: id, axes: {...emptyContinuityAxes(), ...axes}, freshness });
test('full pool compares late candidates before the 64-song cap', () => {
  const rows = Array.from({length: 198}, (_, i) => row(`id${i}`, { identityCosine: i/198, endpointCosine: i/198 }));
  const base = rankContinuity(rows, 'hold');
  const basis = new Map(base.map(r => [r.id, r.continuity]));
  const slate = rankContinuity(base.slice(0, CONTINUITY_DETAIL_SIZE), 'hold', basis).slice(0, CONTINUITY_SLATE_SIZE);
  assert.equal(slate.length, 64);
  assert.equal(slate[0].id, 'id197');
  assert.equal(slate[0].continuity.boundaryRank, 197.5/198);
  assert.ok(!slate.some(r => r.id === 'id0'));
});
test('metadata uses seam keys, half/double tempo, and distinguishes unknown from incompatible', () => {
  assert.deepEqual(metadataContinuity({bpm:70,key:'2B',keyEnd:'11A'}, {bpm:140,key:'4A',keyStart:'11B'}), { harmonicCompatibility:.8,tempoCompatibility:1 });
  assert.deepEqual(metadataContinuity(null, {bpm:140,key:'11B'}), {harmonicCompatibility:null,tempoCompatibility:null});
  assert.deepEqual(metadataContinuity({bpm:90,key:'11A'}, {bpm:123,key:'5B'}), {harmonicCompatibility:0,tempoCompatibility:0});
});
test('small signed motion preference never rewards a larger arousal jump over a comparable small step', () => {
  const common = {identityCosine:.9,endpointCosine:.9,harmonicCompatibility:1,tempoCompatibility:1};
  const rows = [row('jump',{...common,arousalDelta:7}),row('up',{...common,arousalDelta:1}),row('down',{...common,arousalDelta:-1})];
  assert.equal(rankContinuity(rows,'build')[0].id,'up');
  assert.equal(rankContinuity(rows,'release')[0].id,'down');
  assert.equal(rankContinuity(rows,'hold').at(-1)?.id,'jump');
});
test('missing comparisons stay null, with explicit coverage and deterministic tiers', () => {
  const result = rankContinuity([row('unknown'),row('metadata',{harmonicCompatibility:1}),row('measured',{identityCosine:.8,endpointCosine:.7})],'hold');
  assert.deepEqual(result.map(r=>r.id),['measured','metadata','unknown']);
  assert.equal(result[2].continuity.score,null);
  assert.equal(result[2].continuity.coverage,0);
  assert.equal(result[2].continuity.boundaryRank,null);
  assert.equal(result[1].axes.identityCosine,null);
});
test('frozen full-cohort ranks, including nulls, cannot be rewritten by detail stage', () => {
  const rows = [row('a',{identityCosine:0,endpointCosine:0}),row('b',{identityCosine:1,endpointCosine:1})];
  const basis = new Map([['a',{identityRank:null,boundaryRank:.125}],['b',{identityRank:.75,boundaryRank:.75}]]);
  const result=rankContinuity(rows.slice(0,1),'hold',basis)[0];
  assert.equal(result.continuity.identityRank,null);
  assert.equal(result.continuity.boundaryRank,.125);
});
