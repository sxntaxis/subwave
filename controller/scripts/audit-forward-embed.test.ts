// "Tag library" on a station with embeddings enabled must still index new
// tracks. The canonical path returned before the embed phase, so tracks added
// since then have no vector and no similarity tool can surface them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'audit-embed-'));
process.env.STATE_DIR = root;
const db = await import('../src/music/library-db.js');

test('a normal tag run embeds a new track into the existing index', async () => {
  const web = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    res.setHeader('content-type', 'application/json');
    if (u.pathname.startsWith('/rest/')) {
      const body: any = { status: 'ok' };
      if (u.pathname.includes('getAlbumList2')) {
        body.albumList2 = { album: Number(u.searchParams.get('offset') || 0) === 0 ? [{ id: 'a1', name: 'A', songCount: 2 }] : [] };
      } else if (u.pathname.includes('getAlbum')) {
        body.album = { id: 'a1', name: 'A', song: ['old', 'new'].map(id => ({ id, title: id, artist: 'X', album: 'A', albumId: 'a1', duration: 200 })) };
      }
      return res.end(JSON.stringify({ 'subsonic-response': body }));
    }
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const input = JSON.parse(raw || '{}').input;
      const rows = Array.isArray(input) ? input : [input];
      res.end(JSON.stringify({ object: 'list', model: 'test-embed', usage: { prompt_tokens: 1, total_tokens: 1 },
        data: rows.map((_: unknown, index: number) => ({ object: 'embedding', index, embedding: [0, 1, 0, 0] })) }));
    });
  });
  await new Promise<void>(r => web.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  const sock = join(root, 'c.sock');
  const coyote = net.createServer(s => {
    let raw = '';
    s.on('data', c => {
      raw += c;
      if (!raw.includes('\n')) return;
      const ids = JSON.parse(raw).tracks.map((t: any) => t.navidromeId);
      s.end(JSON.stringify({ ok: true, version: 1, result: { expectedIds: ids, returnedIds: ids, codexTurns: 0,
        integrityRetries: 0, rescueTurns: 0,
        tracks: ids.map((coyoteTrackId: string) => ({ coyoteTrackId, outcome: 'SEMANTIC_LABELS', moods: ['warm'] })) } }) + '\n');
    });
  });
  await new Promise<void>(r => coyote.listen(sock, r));
  writeFileSync(join(root, 'settings.json'), JSON.stringify({
    embedding: { enabled: true, provider: 'openai-compatible', model: 'test-embed', baseUrl: `${base}/v1`, apiKey: 'x' },
  }));
  await db.open({ embeddingDim: 4 });
  db.upsertTrackMeta('old', { title: 'old', artist: 'X' } as any);
  db.upsertTrackVector('old', [1, 0, 0, 0], null);
  db.setEmbeddingMeta('openai-compatible:test-embed', 4, 'plain', 1);
  db.close();

  const child = spawn('npx', ['tsx', 'src/music/tag-library.ts', '--skip-enrich', '--skip-analyze'], {
    env: { ...process.env, NAVIDROME_URL: base, NAVIDROME_USER: 'u', NAVIDROME_PASS: 'p', COYOTE_SOCKET_PATH: sock, ANALYZE_URL: '' },
  });
  let out = '';
  child.stdout.on('data', c => { out += c; });
  child.stderr.on('data', c => { out += c; });
  const code = await new Promise(r => child.on('exit', r));
  web.close(); coyote.close();
  await db.open({ embeddingDim: 4, adoptStoredDim: true });
  const has = { old: db.hasVector('old'), new: db.hasVector('new') };
  db.close();
  assert.equal(code, 0, out);
  assert.deepEqual(has, { old: true, new: true }, out);
});
