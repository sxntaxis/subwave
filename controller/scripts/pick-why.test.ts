// Pins music/pick-why.ts: the AIR log's machine line. The bands are the
// picker's own (mix.ts bpmCompat/keyCompat), so these cases are the ones a
// listener would read off the strip — an octave that must NOT read as a
// collapse, a Camelot clash, and the chips that must vanish rather than print a
// zero when the analyzer never touched the track.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPickWhy, tempoDeltaPercent } from '../src/music/pick-why.js';

const signal = (why, key) => why.signals.find(s => s.key === key);

test('tempo delta folds half/double time like the ranker does', () => {
  // 72 after 144 is the same pulse: bpmCompat scores it 1, so the strip must
  // agree. Measured raw it would print a 50% collapse the mixer never hears.
  assert.equal(tempoDeltaPercent(144, 72), 0);
  assert.equal(tempoDeltaPercent(128, 64), 0);
  // Real pair from the station: 136 → 143.6 reads as a nudge up.
  assert.ok(Math.abs((tempoDeltaPercent(136, 143.6) ?? NaN) - 5.588) < 0.01);
  // The folded candidate must win over the raw one when it is nearer.
  assert.equal(Math.round(tempoDeltaPercent(140, 71) ?? NaN), 1);
  assert.equal(tempoDeltaPercent(0, 120), null);
  assert.equal(tempoDeltaPercent(120, null), null);
});

test('a full line reads as the receipt, not an apology', () => {
  const { why, text } = buildPickWhy({
    anchorBpm: 136, anchorKey: '7A',
    bpm: 143.6, key: '4B',
    similarity: 0.4542,
    daysSinceAired: 48.2,
  });
  assert.equal(text, 'AUTO · BPM 144 ▲6% · KEY 7A→4B · CLAP 45% · FRESH 48d');
  assert.deepEqual(why.signals.map(s => s.key), ['bpm', 'key', 'clap', 'fresh']);
  assert.equal(signal(why, 'bpm').tone, 'close');
  // 7A → 4B is a different number AND a different letter: a clash, and the one
  // thing in the row worth printing at full ink.
  assert.equal(signal(why, 'key').tone, 'clash');
  assert.equal(signal(why, 'clap').tone, 'close');
  assert.equal(signal(why, 'fresh').value, '48d');
});

test('harmonic neighbours score, they do not clash', () => {
  const same = buildPickWhy({ anchorBpm: 120, anchorKey: '8A', bpm: 120, key: '8A' }).why;
  assert.equal(signal(same, 'key').tone, 'match');
  // Same number, other letter = relative major/minor.
  assert.equal(signal(buildPickWhy({ anchorKey: '8A', key: '8B' }).why, 'key').tone, 'close');
  // Adjacent on the wheel.
  assert.equal(signal(buildPickWhy({ anchorKey: '8A', key: '9A' }).why, 'key').tone, 'close');
  // Two steps away, same letter = no harmonic relation.
  assert.equal(signal(buildPickWhy({ anchorKey: '8A', key: '10A' }).why, 'key').tone, 'clash');
});

test('a move under one percent prints no arrow', () => {
  const { why } = buildPickWhy({ anchorBpm: 120, bpm: 120.4 });
  assert.equal(signal(why, 'bpm').delta, undefined);
  assert.equal(signal(why, 'bpm').tone, 'match');
});

test('absent facts are omitted, never zeroed', () => {
  const { why, text } = buildPickWhy({});
  assert.deepEqual(why.signals, []);
  assert.equal(text, 'AUTO');
  assert.equal(signal(why, 'bpm'), undefined);
  assert.equal(signal(why, 'clap'), undefined);
  // A tempo with no anchor tempo keeps the value and drops the claim about
  // movement.
  const solo = buildPickWhy({ bpm: 98.4 }).why;
  assert.equal(signal(solo, 'bpm').value, '98');
  assert.equal(signal(solo, 'bpm').delta, undefined);
  assert.equal(signal(solo, 'bpm').tone, 'plain');
});

test('freshness says NEW only when the station provably never aired it', () => {
  assert.equal(signal(buildPickWhy({ neverAired: true }).why, 'fresh').value, 'NEW');
  // Unknown history is not the same claim as "never played".
  assert.equal(signal(buildPickWhy({}).why, 'fresh'), undefined);
  // Recently aired is not "fully fresh" — the 14-day ramp is the ranker's.
  assert.equal(signal(buildPickWhy({ daysSinceAired: 2 }).why, 'fresh').tone, 'plain');
  assert.equal(signal(buildPickWhy({ daysSinceAired: 20 }).why, 'fresh').tone, 'match');
});

test('similarity is clamped and banded on the measured CLAP distribution', () => {
  assert.equal(signal(buildPickWhy({ similarity: 0.72 }).why, 'clap').value, '72%');
  assert.equal(signal(buildPickWhy({ similarity: 0.72 }).why, 'clap').tone, 'match');
  // Two random tracks off this library already sit near .60, so .3 is a real
  // reading of "not alike", not a midpoint.
  assert.equal(signal(buildPickWhy({ similarity: 0.31 }).why, 'clap').tone, 'loose');
  assert.equal(signal(buildPickWhy({ similarity: 0.12 }).why, 'clap').tone, 'clash');
  assert.equal(signal(buildPickWhy({ similarity: 4 }).why, 'clap').value, '100%');
});
