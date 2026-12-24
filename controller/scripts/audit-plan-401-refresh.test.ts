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

test('one 401 on a session with a valid refresh token refreshes; it does not demand a new sign-in', async () => {
  const { exportJWK, generateKeyPair, SignJWT } = await import('jose');
  const { planSession } = await import('../src/llm/internal/provider/chatgpt-plan.js');
  assert.ok(djObject && z);
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'k1', alg: 'RS256', use: 'sig' };
  const idToken = await new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer('https://auth.openai.com').setAudience('fixture_client').setSubject('fixture-subject')
    .setIssuedAt().setExpirationTime('1h').sign(privateKey);
  let refreshes = 0;
  let accepted = 'Bearer new-1';
  handler = (req, res) => {
    req.resume();
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)); };
    if (req.url === '/.well-known/jwks.json') return json(200, { keys: [jwk] });
    if (req.url === '/api/accounts/oauth/token') {
      refreshes++;
      return json(200, { access_token: `new-${refreshes}`, refresh_token: `new-r${refreshes}`, id_token: idToken, expires_in: 3600 });
    }
    if (req.headers.authorization !== accepted) return json(401, { error: { code: 'token_expired' } });
    res.end(`data: ${JSON.stringify(text('hola'))}\n\n`);
  };
  await assert.rejects(djText({ prompt: 'x' }));
  assert.equal(await djText({ prompt: 'x' }), 'hola', 'the next call recovers by itself');
  assert.equal(refreshes, 1);

  // A freshly refreshed token that is refused as well is a real sign-out: stop.
  accepted = 'nobody';
  for (let i = 0; i < 4; i++) await assert.rejects(djText({ prompt: 'x' }));
  assert.equal(refreshes, 2, 'exactly one more refresh, no loop');
  assert.equal((await planSession().status()).status, 'reauth_required');
});
