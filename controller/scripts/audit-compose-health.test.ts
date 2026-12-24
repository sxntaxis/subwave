// caddy and web wait for controller `service_healthy`, so its healthcheck must
// be liveness: a dead or unconfigured Navidrome must not keep the edge (stream,
// /onboarding) down.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('the prod controller healthcheck does not depend on Navidrome', () => {
  const yml = readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8');
  assert.match(yml, /controller:\s*\n\s*condition: service_healthy/);
  const probe = yml.match(/curl[^"]*http:\/\/localhost:7701(\/\w+)/);
  assert.equal(probe?.[1], '/health');
});
