// A pick that finishes after its track has already changed is rightly dropped
// as stale, but the track now on air must still get a pick of its own. Drives
// the real runPickCycle over the pool path against a fake Navidrome; the LLM
// is unreachable, so the pool falls back to its first candidate.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';

process.env.STATE_DIR = mkdtempSync(join(tmpdir(), 'audit-stale-'));
let onRandom: (() => void) | null = null;
let n = 0;
const nav = http.createServer((req, res) => {
  const body: any = { status: 'ok' };
  if (req.url?.includes('/getRandomSongs')) {
    onRandom?.();
    body.randomSongs = { song: Array.from({ length: 10 }, () => {
      n++;
      return { id: `s${n}`, title: `Song ${n}`, artist: `Artist ${n}`, album: `Album ${n}`, duration: 200 };
    }) };
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ 'subsonic-response': body }));
});
await new Promise<void>(r => nav.listen(0, '127.0.0.1', r));
process.env.NAVIDROME_URL = `http://127.0.0.1:${(nav.address() as AddressInfo).port}`;
process.env.NAVIDROME_USER = 'u';
process.env.NAVIDROME_PASS = 'p';

const settings = await import('../src/settings.js');
const { queue } = await import('../src/broadcast/queue.js');
await settings.load();
const llm = settings.get().llm as any;
Object.assign(llm, { provider: 'ollama', model: 'none', ollamaUrl: 'http://127.0.0.1:9', pickerAgent: false });

const item = (id: string): any => ({
  track: { id, title: id, artist: `by ${id}`, duration: 200 },
  startedAt: new Date().toISOString(), source: 'ai',
});

test('a stale-dropped pick is replaced by one for the track now on air', async () => {
  const q = queue as any;
  const logs: string[] = [];
  q.log = (kind: string, msg: string) => { logs.push(`${kind}: ${msg}`); };
  q.persist = () => {};
  q.drainToLiquidsoap = async () => {};
  q.autoPick = true;
  q.autoLink = false;
  q.current = item('A');
  q.upcoming = [];
  // A ends while the pick for it is still being made. The watcher cannot start
  // a cycle for B, because pickerBusy is held by A's cycle.
  onRandom = () => { onRandom = null; q.current = item('B'); };
  q.runPickCycle({ isAutonomous: true });
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
    if (!q.pickerBusy) break;
  }
  assert.ok(logs.some(l => l.startsWith('stale-pick')), `setup: first pick went stale\n${logs.join('\n')}`);
  assert.equal(q.upcoming.length, 1, `B has nothing queued behind it\n${logs.join('\n')}`);
});

test.after(() => { nav.close(); setTimeout(() => process.exit(), 50).unref(); });
