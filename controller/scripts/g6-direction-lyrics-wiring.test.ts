// Pins that the two G6 features stay connected on the unified line: MI v2.3
// musical direction in the pick paths, and lyric-theme requests in the request
// path. Both are env-gated (SUBWAVE_MUSIC_DIRECTION_V1 / SUBWAVE_MI_*), so
// nothing else would notice them being unplugged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), 'utf8');

test('the agent pick path captures the direction authority and commits proposals only after admission', () => {
  const dj = src('broadcast/dj-agent.ts');
  assert.match(dj, /const directionRevision = musicalDirectionEnabled\(\) \? musicDirection\.revision\(\)/);
  assert.match(dj, /musicDirection\.offerProposal\(song\.id, directionRevision/);
  assert.match(dj, /musicDirection\.offerDevelopment\(song\.id, token, directionRevision/);
  assert.match(dj, /onAccepted: receipt => \{ acceptedReceipt = receipt;/);
  assert.match(dj, /airtimeSnapshotValid\(airSnapshot/);
  assert.match(dj, /advanceRun\(djMode && !musicalDirectionEnabled\(\)/);
});

test('the pool path and the pick event carry the live direction', () => {
  const dj = src('broadcast/dj-agent.ts');
  assert.match(dj, /directionEnergy: directionSnap\?\.steering\?\.kind === 'lift'/);
  assert.match(dj, /\$\{arcClause\}\$\{temporalClause\}\$\{directionClause\}\$\{trajectoryClause\}/);
  assert.match(dj, /scope\.directionEnergy = 'build'/);
});

test('a lyric-theme request is planned, searched in stored lyrics and grounded before it can queue', () => {
  const dj = src('broadcast/dj-agent.ts');
  assert.match(dj, /export function prepareLyricRequestSlate/);
  assert.match(dj, /searchLyricsTheme\(topic, 32, activePlan\.concepts\)/);
  assert.match(dj, /lyricTheme: \{ topic, mode: candidatePlan\.mode, candidates: candidateHits \}/);
  assert.match(dj, /groundedLyricChoice\(object, lyricSeen\)/);
  assert.match(dj, /priorityLane: 'listener', humanRequestId,\n\s+introScript/);
  assert.match(dj, /refused: 'no-lyric-evidence'/);
});

test('the request route refuses an unverifiable lyric subject instead of guessing a genre', () => {
  const route = src('routes/request.ts');
  assert.match(route, /humanRequestId: entry\.id, lyricIntent/);
  assert.match(route, /agentRes\?\.refused === 'no-lyric-evidence'/);
  assert.match(route, /observedLyricIntent as LyricIntent \| null\)\?\.mode === 'required'/);
});
