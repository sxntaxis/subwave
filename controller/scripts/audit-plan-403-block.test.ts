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

test('an unrelated 403 does not lock the whole ChatGPT account until a manual retry', async () => {
  const { planSession } = await import('../src/llm/internal/provider/chatgpt-plan.js');
  handler = (req, res) => {
    req.resume();
    // An edge/proxy refusal: HTML body, no subscription admission code.
    res.writeHead(403, { 'Content-Type': 'text/html' }).end('<html>Attention required</html>');
  };
  await assert.rejects(djText({ prompt: 'x' }));
  assert.equal((await planSession().status()).status, 'connected');
  // The edge recovers. Selecting another model must be able to work at once.
  handler = (req, res) => { req.resume(); res.end(`data: ${JSON.stringify(text('ok'))}\n\n`); };
  await settings.update({ llm: { model: 'other-model' } });
  assert.equal(await djText({ prompt: 'x' }), 'ok');
});

test('a real admission refusal is still persisted', async () => {
  const { planSession } = await import('../src/llm/internal/provider/chatgpt-plan.js');
  handler = (req, res) => {
    req.resume();
    res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'subscription_sharing_user_not_eligible' } }));
  };
  await assert.rejects(djText({ prompt: 'x' }));
  assert.equal((await planSession().status()).error, 'admission_denied');
});
