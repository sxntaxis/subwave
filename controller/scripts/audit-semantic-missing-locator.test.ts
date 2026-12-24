// One track that left Navidrome mid-run must cost that track, not the other
// 23 in its batch: they were skipped, never sent and never counted.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'audit-sem-'));
process.env.STATE_DIR = root;
process.env.COYOTE_SOCKET_PATH = join(root, 'c.sock');
const db = await import('../src/music/library-db.js');
const { semanticTagIds } = await import('../src/music/tag-library/semantic.js');

test('a missing locator skips only its own track', async () => {
  await db.open({ embeddingDim: 4 });
  let sent = 0;
  const server = net.createServer(socket => {
    let data = '';
    socket.on('data', chunk => {
      data += chunk;
      if (!data.includes('\n')) return;
      const tracks = JSON.parse(data).tracks as Array<{ navidromeId: string }>;
      sent += tracks.length;
      const expectedIds = tracks.map(t => `c-${t.navidromeId}`);
      socket.end(JSON.stringify({ ok: true, version: 1, result: {
        expectedIds, returnedIds: expectedIds, codexTurns: 1, integrityRetries: 0, rescueTurns: 0,
        tracks: expectedIds.map(coyoteTrackId => ({
          coyoteTrackId, applied: true, path: '/x', outcome: 'SEMANTIC_LABELS', moods: ['warm'], provider_calls: 0,
        })),
      } }) + '\n');
    });
  });
  await new Promise<void>(r => server.listen(process.env.COYOTE_SOCKET_PATH, r));
  const ids = Array.from({ length: 24 }, (_, i) => `t${i}`);
  for (const id of ids) db.upsertTrackMeta(id, { title: id, artist: 'x' } as any);
  const songs = new Map(ids.slice(1).map(id => [id, { id, title: id, artist: 'x' }]));
  const stats = await semanticTagIds(ids, songs);
  server.close();
  console.log(JSON.stringify({ sent, ...stats }));
  assert.equal(sent, 23);
  assert.equal(stats.labels, 23);
  assert.equal(stats.failures, 1);
  assert.equal(stats.processed, 24);
  db.close();
});
