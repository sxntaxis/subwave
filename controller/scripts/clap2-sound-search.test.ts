import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLAP2_GENERATION } from '../src/music/clap2-generation-store.js';
import { searchClap2Sound } from '../src/music/clap2-sound-search.js';
const values = new Float32Array(640); values[0] = 1;
const vector = { generation: CLAP2_GENERATION, values };
const initial = { path: '/scratch/generation.db', generation: CLAP2_GENERATION, token: 'one' };
const base = () => ({ binding: () => initial, query: 'warm guitar', k: 2, timeoutMs: 1000,
  encoder: { text: async () => ({ ok: true as const, value: [{ vector, rawNorm: 1 }] }) },
  search: async () => [{ id: 'a', similarity: .7 }] });
test('same-space text flows to bounded index with exclusions', async () => {
  const b = base();
  assert.deepEqual(await searchClap2Sound({ ...b, exclude: new Set(['b']), search: async (binding, q, k, exclude) => {
    assert.deepEqual(binding, initial); assert.equal(q, vector); assert.equal(k, 2); assert.ok(exclude.has('b'));
    return [{ id: 'a', similarity: -.1 }];
  }}), { status: 'available', hits: [{ id: 'a', similarity: -.1 }] });
});
test('generation change while encoding or searching rejects result', async () => {
  for (const phase of ['encode', 'search']) {
    let token = 'one'; const b = base();
    assert.deepEqual(await searchClap2Sound({ ...b, binding: () => ({ ...initial, token }),
      encoder: { text: async () => { if (phase === 'encode') token = 'two'; return b.encoder.text(); } },
      search: async () => { assert.equal(phase, 'search'); token = 'two'; return b.search(); } }), { status: 'unavailable', reason: 'generation' });
  }
});
test('no fallback for wrong model, index failure or excluded hit', async () => {
  const b = base();
  assert.deepEqual(await searchClap2Sound({ ...b, binding: () => ({ ...initial, generation: 'legacy' }) }), { status: 'unavailable', reason: 'generation' });
  assert.deepEqual(await searchClap2Sound({ ...b, search: async () => null }), { status: 'unavailable', reason: 'index' });
  assert.deepEqual(await searchClap2Sound({ ...b, exclude: new Set(['a']) }), { status: 'unavailable', reason: 'index' });
  assert.deepEqual(await searchClap2Sound({ ...b, search: async () => [] }), { status: 'available', hits: [] });
});
test('absolute deadline and external cancellation remain bounded even if backend hangs', async () => {
  const b = base();
  assert.deepEqual(await searchClap2Sound({ ...b, timeoutMs: 25, search: async () => new Promise(() => {}) }), { status: 'unavailable', reason: 'deadline' });
  const c = new AbortController();
  const pending = searchClap2Sound({ ...b, signal: c.signal, search: async () => new Promise(() => {}) }); c.abort();
  assert.deepEqual(await pending, { status: 'unavailable', reason: 'aborted' });
});
