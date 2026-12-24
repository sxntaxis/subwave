import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';

const root = mkdtempSync(join(tmpdir(), 'audit-plan-'));
const dir = join(root, 'credentials');
mkdirSync(dir, { mode: 0o700 });
writeFileSync(join(dir, 'session.json'), JSON.stringify({
  version: 1, clientId: 'fixture_client', subject: 'fixture-subject',
  credentials: { accessToken: 'fixture-token', refreshToken: 'fixture-refresh', idToken: 'fixture-id', expiresAt: Date.now() + 3_600_000, scopes: ['chatgpt.tokens.use.direct'] },
}), { mode: 0o600 });
process.env.STATE_DIR = join(root, 'state');
mkdirSync(process.env.STATE_DIR);
process.env.SUBWAVE_CHATGPT_PLAN_DIR = dir;

// Local stand-in for the provider: every outbound call lands on this server.
let handler: RequestListener = (_req, res) => { res.writeHead(500).end(); };
const server = createServer((req, res) => handler(req, res));
await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => realFetch(`${local}${new URL(String(url)).pathname}`, init);
const settings = await import('../src/settings.js');
const { djText, djObject } = await import('../src/llm/sdk.js');
await settings.load();
await settings.update({ llm: { provider: 'chatgpt-plan', model: 'fixture-model', fallback: { enabled: false } } });
const text = (value: string) => ({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: value }] }], usage: { input_tokens: 5, output_tokens: 4 } } });
test.after(() => {
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

test('a hung plan request is not re-sent on the same leg', async () => {
  // The production ceiling is 90 s per request; shorten only that timer.
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => original.call(AbortSignal, ms === 90_000 ? 60 : ms);
  let requests = 0;
  handler = (req) => { requests++; req.resume(); /* never answers */ };
  try {
    await assert.rejects(djText({ prompt: 'x' }));
    assert.equal(requests, 1, 'djText: one 90 s wait, not three');
    requests = 0;
    await assert.rejects(djObject({ prompt: 'x', schema: z.object({ id: z.string() }) }));
    assert.ok(requests <= 2, `djObject sent ${requests} requests (90 s each)`);
  } finally { AbortSignal.timeout = original; }
});
