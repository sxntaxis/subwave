// /library/retag asks Coyote for the same canonical semantic decision as a bulk
// run, but stored it as source 'llm' with another hash/model label. The next
// "Tag library" run therefore re-selected the track and asked for it again.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'audit-retag-'));
process.env.STATE_DIR = root;
process.env.COYOTE_SOCKET_PATH = join(root, 'c.sock');
writeFileSync(join(root, 'settings.json'), JSON.stringify({
  embedding: { enabled: false, enrichment: { lastfmTags: false, lyrics: false, originalYear: false } },
}));
const nav = http.createServer((_req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ 'subsonic-response': { status: 'ok', song: { id: 't1', title: 'T', artist: 'A', album: 'B', path: 'a.flac' } } }));
});
await new Promise<void>(r => nav.listen(0, '127.0.0.1', r));
process.env.NAVIDROME_URL = `http://127.0.0.1:${(nav.address() as AddressInfo).port}`;

const coyote = net.createServer(s => s.on('data', () => s.end(JSON.stringify({ ok: true, version: 1, result: {
  applied: true, coyoteTrackId: 'c1', path: 'a.flac', outcome: 'SEMANTIC_LABELS', moods: ['warm'], provider_calls: 1,
  metadata: { prompt_static_sha256: 'f'.repeat(64), actual_model: 'some-model' },
} }) + '\n')));
await new Promise<void>(r => coyote.listen(process.env.COYOTE_SOCKET_PATH, r));

const express = (await import('express')).default;
const settings = await import('../src/settings.js');
await settings.load();
const library = await import('../src/music/library.js');
const db = await import('../src/music/library-db.js');
await library.load();
const { router } = await import('../src/routes/library.js');

test('a manual retag is not paid for again by the next tag run', async () => {
  const app = express().use(express.json()).use(router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/library/retag`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 't1' }),
  });
  const body = await res.json();
  server.close();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(db.getTrack('t1')?.moods, ['warm']);
  assert.deepEqual(db.semanticScopeIds(), [], `stored source=${db.getTrack('t1')?.source}`);
});
test.after(() => { nav.close(); coyote.close(); setTimeout(() => process.exit(), 50).unref(); });
