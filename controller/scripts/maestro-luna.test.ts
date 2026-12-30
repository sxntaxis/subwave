import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SEMANTIC_MOODS, sha256Text, stableJson } from '../src/music/semantic/contract-v2.js';
import { LunaError, lunaProvenance, makeCodexInvoke, runLunaBatch } from '../src/music/semantic/luna-codex.js';
import { configuredLunaProducer } from '../src/music/semantic/luna-producer.js';
import { openLunaProducer, renderArrival } from '../src/music/semantic/luna-producer.js';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

// The mood-by-AI switch is off by default; the transport tests below exercise the real
// child transport, so they switch it on for this file only. The off-by-default test restores it.
process.env.MAESTRO_MOOD_AI = 'on';

const SOURCE = 'a'.repeat(64);
const inputs = (id: string) => ({
  id, rendered: stableJson({ id, title: 'Café', artist: 'Fixture', album: 'Synthetic',
    year: 2026, genres: [], evidence: 'Synthetic evidence for contract tests.' }),
});
const warm = (id: string) => ({
  id, e: 'S', m: Object.fromEntries(SEMANTIC_MOODS.map(mood => [mood, mood === 'Warm' ? ['Y', 'M'] : ['N']])),
  b: ['N', 'N', 'N'],
});
const byId = (id: string) => ({ navidromeId: id });

test('basic arrival matches the canonical Python renderer fixture byte for byte', () => {
  // Generated from Coyote render_input with absent lyrics and analysis, not
  // from SubWave. The hash includes Coyote's surrounding one-track array.
  const input = renderArrival({
    id: 'fixture-01', sourceSha256: SOURCE, claimId: 'fixture-claim',
    title: 'Café "🌊"', artist: 'Fixture', album: 'Synthetic', year: '2026',
  });
  assert.equal(sha256Text(`[${input.rendered}]`), '2824bf2c7e56ec09f25e59fd41053fc7c1ff7e3c74bc44f038f9d3801a0d4ced');
  const evidence = JSON.parse(input.rendered).evidence as string;
  assert.doesNotMatch(evidence, /Measured audio|provider-confirmed text excerpt/);
});

test('certified revision refresh keeps pending and materialized replay and protects manual edits', async t => {
  const directory = createTempDir(join(tmpdir(), 'luna-revision-'));
  t.after(() => removeTempDir(directory));
  let revision = SOURCE;
  let state: 'ABSENT' | 'PENDING' | 'MATERIALIZED' | 'STALE' | 'MANUAL_PROTECTED' = 'ABSENT';
  let current = false;
  let calls = 0;
  let reads = 0;
  const options = { socketPath: join(directory, 'socket'), directory, executable: '/fixture',
    automaticArrivalEvidence: true };
  const deps = {
    resolve: async () => ({ track_id: 'A', current_path: '/fixture.flac',
      resolution: 'navidrome_alias', file_sha256: revision }),
    revision: async (_socket: string, id: string, hash: string) => {
      reads++;
      return { id, sourceSha256: hash, claimId: 'claim', title: `Title ${hash[0]}`,
        artist: 'Artist', album: 'Album', year: '2026' };
    },
    status: async () => ({ state, current }),
    invoke: async () => { calls++; return [warm('A')]; },
    handoff: async (_socket: string, decision: { id: string }) => {
      if (state === 'ABSENT') state = 'PENDING';
      return { patchId: `subwave:${decision.id}`, state: state === 'MATERIALIZED' ? 'MATERIALIZED' as const : 'PENDING' as const };
    },
  };
  let producer = openLunaProducer(options, deps);
  assert.equal((await producer.batch([byId('nav')])).tracks[0].writerStatus, 'PENDING');
  revision = 'b'.repeat(64);
  assert.equal((await producer.batch([byId('nav')])).tracks[0].writerStatus, 'PENDING');
  assert.equal(calls, 1);
  state = 'MATERIALIZED'; current = true;
  assert.equal((await producer.batch([byId('nav')])).tracks[0].reused, true);
  assert.equal(calls, 1);
  current = false;
  const updated = await producer.batch([byId('nav')]);
  assert.equal(updated.codexTurns, 1);
  assert.equal(calls, 2);
  assert.equal(reads, 4);
  producer.close();
  state = 'MANUAL_PROTECTED';
  producer = openLunaProducer(options, deps);
  try {
    const protectedResult = await producer.batch([byId('nav')]);
    assert.equal(protectedResult.tracks[0].outcome, 'LUNA_MANUAL_PROTECTED');
    assert.equal(calls, 2);
  } finally {
    producer.close();
  }
});

test('Luna provenance matches Python canonical input and run fingerprints', () => {
  const provenance = lunaProvenance(inputs('track-a'));
  assert.equal(provenance.semantic_input_sha256, 'f74398e804ec413b448c27c12cc96735ccdfadbb9bc86b8e132511c8f79d013c');
  assert.equal(provenance.semantic_run_fingerprint, 'b032823b2c0f31e18ce69ec855649c5ddc4dd849e625a489d78033eafdbcd5f6');
  assert.equal(provenance.model, 'gpt-5.6-luna');
  assert.equal(provenance.provider, 'codex-chatgpt');
});

test('Luna rejects reorder and invalid Bittersweet, then rescues only missing IDs', async () => {
  const requested: string[][] = [];
  const result = await runLunaBatch([inputs('B'), inputs('A')], async batch => {
    requested.push(batch.map(row => row.id));
    if (requested.length === 1) return [warm('A'), warm('B')];
    if (batch.length === 1) return [warm('A')];
    const invalid = warm('A');
    invalid.m.Bittersweet = ['Y', 'M'];
    return [warm('B'), invalid];
  });
  assert.deepEqual(requested, [['B', 'A'], ['B', 'A'], ['B', 'A'], ['A']]);
  assert.equal(result.codexTurns, 4);
  assert.equal(result.integrityRetries, 1);
  assert.equal(result.rescueTurns, 1);
  assert.deepEqual([...result.results.keys()], ['B', 'A']);
});

function fixture(directory: string, ids: string[]) {
  const evidencePath = join(directory, 'evidence.json');
  const artifact = JSON.stringify({
    renderer: 'semantic-evidence-renderer-2.1.1',
    tracks: ids.map(id => ({ ...inputs(id), sourceSha256: SOURCE, identity: 'ACCEPTED' })),
  });
  writeFileSync(evidencePath, artifact);
  return {
    socketPath: join(directory, 'maestro.sock'), evidencePath, evidenceSha256: sha256Text(artifact),
    directory, executable: join(directory, 'fixture-codex'),
  };
}

test('real child transport pins Codex flags and replays a durable decision after restart', async t => {
  const directory = createTempDir(join(tmpdir(), 'luna-child-'));
  t.after(() => removeTempDir(directory));
  const options = fixture(directory, ['track-a']);
  writeFileSync(options.executable, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const args = process.argv.slice(2);
assert.deepEqual(args.slice(0, 12), [
  'exec','--ephemeral','--json','--skip-git-repo-check','--ignore-user-config','--ignore-rules',
  '--sandbox','read-only','--model','gpt-5.6-luna','-c','model_reasoning_effort="low"'
]);
const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1], 'utf8'));
assert.equal(schema.properties.results.maxItems, 1);
const prompt = fs.readFileSync(0, 'utf8');
const offset = prompt.indexOf('\\n\\nINPUT TRACKS:\\n');
assert.ok(offset > 0);
assert.equal(JSON.parse(prompt.slice(offset + '\\n\\nINPUT TRACKS:\\n'.length))[0].title, 'Café');
fs.writeFileSync(args[args.indexOf('--output-last-message')+1], JSON.stringify({results: [${JSON.stringify(warm('track-a'))}]}));
console.log(JSON.stringify({type: 'thread.started'}));
console.log(JSON.stringify({type: 'turn.completed',usage:{input_tokens:1,output_tokens:1},
  model:'impostor-model'}));
`, { mode: 0o700 });
  let revision = SOURCE;
  const resolve = async () => ({ track_id: 'track-a', current_path: '/fixture/track-a.flac',
    resolution: 'navidrome_alias', file_sha256: revision });
  let durableId = '';
  const producer = openLunaProducer(options, {
    resolve,
    handoff: async (_, decision) => {
      durableId = decision.id;
      throw new Error('simulated socket disconnect');
    },
  });
  try {
    const first = await producer.batch([byId('nav-a')], { id: 'run', limit: 1 });
    assert.equal(first.codexTurns, 1);
    assert.equal(first.tracks[0].writerStatus, 'HANDOFF_PENDING');
  } finally {
    producer.close();
  }
  const restarted = openLunaProducer(options, {
    resolve,
    invoke: async () => assert.fail('cached decision was recomputed'),
    handoff: async (_, decision) => {
      assert.equal(decision.id, durableId);
      assert.deepEqual(decision.moods, ['warm']);
      assert.equal(decision.sourceSha256, SOURCE);
      assert.equal(decision.provenance.requested_model, 'gpt-5.6-luna');
      assert.equal(decision.provenance.observed_model, null);
      assert.equal(decision.provenance.model_verification, 'UNVERIFIED_CODEX_EXEC_JSONL');
      return { patchId: `subwave:${decision.id}`, state: 'MATERIALIZED' };
    },
  });
  try {
    revision = 'b'.repeat(64);
    const retry = await restarted.batch([byId('nav-a')], { id: 'run', limit: 1 });
    assert.equal(retry.codexTurns, 0);
    assert.equal(retry.tracks[0].reused, true);
    assert.equal(retry.tracks[0].applied, true);
  } finally {
    restarted.close();
  }
});

test('a quota pause retains accepted rows, with no second call against an exhausted durable budget', async t => {
  const directory = createTempDir(join(tmpdir(), 'luna-budget-'));
  t.after(() => removeTempDir(directory));
  const options = fixture(directory, ['A', 'B']);
  const resolve = async (_: string, locator: Record<string, unknown>) => ({
    track_id: String(locator.navidromeId), current_path: '/fixture.flac',
    resolution: 'navidrome_alias', file_sha256: SOURCE,
  });
  let calls = 0;
  const producer = openLunaProducer(options, {
    resolve,
    invoke: async () => {
      if (++calls === 2) throw new LunaError('LUNA_USAGE_LIMIT', 'quota');
      const invalid = warm('B');
      invalid.m.Bittersweet = ['Y', 'M'];
      return [warm('A'), invalid];
    },
    handoff: async (_, decision) => ({ patchId: `subwave:${decision.id}`, state: 'PENDING' }),
  });
  try {
    await assert.rejects(producer.batch([byId('A'), byId('B')], { id: 'cohort', limit: 2 }), { code: 'LUNA_USAGE_LIMIT' });
    const replay = await producer.batch([byId('A')], { id: 'cohort', limit: 2 });
    assert.equal(replay.codexTurns, 0);
    assert.equal(replay.tracks[0].writerStatus, 'PENDING');
    await assert.rejects(producer.batch([byId('B')], { id: 'cohort', limit: 2 }), { code: 'LUNA_PROVIDER_BUDGET_EXHAUSTED' });
    assert.equal(calls, 2);
  } finally {
    producer.close();
  }
});

test('the production transport distinguishes quota exits from malformed replies', async t => {
  const directory = createTempDir(join(tmpdir(), 'luna-quota-'));
  t.after(() => removeTempDir(directory));
  const executable = join(directory, 'fixture-codex');
  writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "usage limit reached" >&2\nexit 1\n', { mode: 0o700 });
  await assert.rejects(makeCodexInvoke(executable, directory)([inputs('A')]), { code: 'LUNA_USAGE_LIMIT' });
});

test('Codex events do not attest a model and failed or incomplete turns are rejected', async t => {
  const directory = createTempDir(join(tmpdir(), 'luna-events-'));
  t.after(() => removeTempDir(directory));
  const executable = join(directory, 'fixture-codex');
  const makeChild = (events: object[]) => {
    writeFileSync(executable, `#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2);
fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify({results:[${JSON.stringify(warm('A'))}]}));
for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));
`, { mode: 0o700 });
  };
  const invoke = makeCodexInvoke(executable, directory);
  makeChild([{ type: 'thread.started', model: 'fake-model' },
    { type: 'item.completed', item: { type: 'agent_message', text: '{"model":"fake-model"}' } },
    { type: 'turn.completed', model: 'fake-model', usage: { input_tokens: 1, output_tokens: 1 } }]);
  const reply = await invoke([inputs('A')]);
  assert.ok(reply && !Array.isArray(reply));
  assert.deepEqual(reply.observation, { requested_model: 'gpt-5.6-luna', observed_model: null,
    model_verification: 'UNVERIFIED_CODEX_EXEC_JSONL' });
  makeChild([{ type: 'thread.started' }]);
  assert.equal(await invoke([inputs('A')]), null);
  makeChild([{ type: 'turn.failed' }, { type: 'turn.completed' }]);
  assert.equal(await invoke([inputs('A')]), null);
});

test('missing or stale renderer evidence never reaches Codex or Maestro writes', async t => {
  const directory = createTempDir(join(tmpdir(), 'luna-stale-'));
  t.after(() => removeTempDir(directory));
  const options = fixture(directory, ['stale']);
  const producer = openLunaProducer(options, {
    resolve: async (_, locator) => ({
      track_id: String(locator.navidromeId), file_sha256: 'b'.repeat(64),
      current_path: '/fixture.flac', resolution: 'navidrome_alias',
    }),
    invoke: async () => assert.fail('unverified evidence reached the provider'),
    handoff: async () => assert.fail('unverified evidence reached Maestro writes'),
  });
  try {
    const result = await producer.batch([byId('stale'), byId('missing')]);
    assert.equal(result.codexTurns, 0);
    assert.deepEqual(result.tracks.map(track => track.outcome), ['LUNA_EVIDENCE_STALE', 'LUNA_EVIDENCE_UNAVAILABLE']);
  } finally {
    producer.close();
  }
});

test('mood by AI is off by default: the transport refuses before any child process starts', async t => {
  const previous = process.env.MAESTRO_MOOD_AI;
  delete process.env.MAESTRO_MOOD_AI;
  const directory = createTempDir(join(tmpdir(), 'luna-off-'));
  t.after(() => { removeTempDir(directory); if (previous === undefined) delete process.env.MAESTRO_MOOD_AI; else process.env.MAESTRO_MOOD_AI = previous; });
  const marker = join(directory, 'spawned');
  const executable = join(directory, 'must-not-run');
  writeFileSync(executable, `#!/bin/sh\necho spawned > ${marker}\n`, { mode: 0o700 });
  await assert.rejects(makeCodexInvoke(executable, directory)([inputs('A')]), { code: 'MOOD_AI_POSTPONED' });
  assert.equal(existsSync(marker), false);
  // With the switch off the configured producer does not exist, so no Codex path opens.
  process.env.SUBWAVE_SEMANTIC_BACKEND = 'maestro-luna';
  try {
    assert.equal(configuredLunaProducer(), null);
  } finally {
    delete process.env.SUBWAVE_SEMANTIC_BACKEND;
  }
});
