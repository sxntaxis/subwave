import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { loadVolumePref, saveVolumePref } from '../lib/volume';
import { gainToPosition, positionToGain } from '../lib/volumeTaper';

const db = (gain: number) => 20 * Math.log10(gain);
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    },
  };
});

test('the ends of the travel are exact: silence and unity', () => {
  assert.equal(positionToGain(0), 0);
  assert.equal(positionToGain(1), 1);
  assert.equal(gainToPosition(0), 0);
  assert.equal(gainToPosition(1), 1);
  assert.equal(positionToGain(-1), 0);
  assert.equal(positionToGain(2), 1);
  assert.equal(positionToGain(Number.NaN), 0);
});

test('a 5% step is the same loudness change at the bottom and the top', () => {
  for (let p = 10; p < 100; p += 5) {
    near(db(positionToGain((p + 5) / 100)) - db(positionToGain(p / 100)), 2.5);
  }
});

test('the taper is strictly increasing and its inverse round-trips', () => {
  for (let i = 1; i <= 1000; i++) {
    const p = i / 1000;
    assert.ok(positionToGain(p) > positionToGain((i - 1) / 1000));
    near(gainToPosition(positionToGain(p)), p);
  }
});

test('an old stored amplitude keeps its loudness and moves to mid-travel', () => {
  store.set('subwave-volume', '0.05');
  const position = loadVolumePref();
  assert.ok(position !== null);
  near(positionToGain(position), 0.05);
  assert.equal(Math.round(position * 100), 48);
});

test('the migration runs once and a later save wins over the old key', () => {
  store.set('subwave-volume', '0.05');
  const first = loadVolumePref();
  assert.equal(loadVolumePref(), first);
  saveVolumePref(0.7);
  assert.equal(loadVolumePref(), 0.7);
  assert.equal(store.get('subwave-volume'), '0.05', 'a rollback still finds its own value');
});

test('mute, full, and unusable stored values survive the migration', () => {
  assert.equal(loadVolumePref(), null);
  store.set('subwave-volume', '0');
  assert.equal(loadVolumePref(), 0);
  store.clear();
  store.set('subwave-volume', '1');
  assert.equal(loadVolumePref(), 1);
  store.clear();
  store.set('subwave-volume', 'nope');
  assert.equal(loadVolumePref(), null);
});

test('every write to the audio element goes through the taper', () => {
  const src = readFileSync(new URL('../hooks/usePlayer.ts', import.meta.url), 'utf8');
  const writes = src.match(/\.volume = .*/g) ?? [];
  assert.equal(writes.length, 3);
  for (const w of writes) assert.match(w, /\.volume = positionToGain\(/);
});
