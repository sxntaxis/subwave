import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const state = mkdtempSync(join(tmpdir(), 'subwave-show-route-'));
process.env.STATE_DIR = state;
process.env.ADMIN_USER = 'isolated';
process.env.ADMIN_PASS = 'isolated';
process.env.NAVIDROME_URL = 'http://127.0.0.1:9';
process.env.NAVIDROME_USER = 'isolated';
process.env.NAVIDROME_PASS = 'isolated';

const express = (await import('express')).default;
const settings = await import('../src/settings.js');
const { router } = await import('../src/routes/settings/core.js');
await settings.load();
const app = express();
app.use(express.json());
app.use(router);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('no loopback port');
const url = `http://127.0.0.1:${address.port}/settings`;
const headers = { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from('isolated:isolated').toString('base64')}` };

test('actual settings route accepts coordinated roster and restores it, rejecting unknown hosts', async () => {
  const before = settings.get();
  const previous = { shows: structuredClone(before.shows), schedule: structuredClone(before.schedule) };
  const host = before.personas[0]!.id;
  const shows = Array.from({ length: 64 }, (_, i) => ({ id: `s_fixture_${i}`, name: `Fixture ${i}`, personaId: host }));
  const schedule = Object.fromEntries(Array.from({ length: 7 }, (_, d) => [
    d, Array.from({ length: 24 }, (_, h) => shows[(d * 24 + h) % shows.length]!.id),
  ]));
  const post = (body: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const applied = await post({ shows, schedule });
    assert.equal(applied.status, 200);
    assert.equal(settings.get().shows.length, 64);
    assert.deepEqual(settings.get().schedule, schedule);
    const invalid = await post({ shows: [{ ...shows[0], personaId: 'p_missing' }] });
    assert.equal(invalid.status, 400);
    assert.equal(settings.get().shows.length, 64);
    const rollback = await post(previous);
    assert.equal(rollback.status, 200);
    assert.deepEqual(settings.get().shows, previous.shows);
    assert.deepEqual(settings.get().schedule, previous.schedule);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    rmSync(state, { recursive: true, force: true });
  }
});
