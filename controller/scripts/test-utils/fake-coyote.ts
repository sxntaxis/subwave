// A stand-in for Coyote's IPC socket, for tests that drive POST /library/retag.
// In this fork that route asks Coyote for the moods instead of the LLM, so an
// unanswered socket turns every call into a 503.
//
// Call it before the first import of src/config.js, which reads the path once.
import net from 'node:net';
import { join } from 'node:path';

export async function startFakeCoyote(dir: string, moods: string[] = ['warm']): Promise<net.Server> {
  process.env.COYOTE_SOCKET_PATH = join(dir, 'coyote.sock');
  const server = net.createServer((socket) => {
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (!data.includes('\n')) return;
      const { requestId, track } = JSON.parse(data);
      socket.end(`${JSON.stringify({
        ok: true, version: 1, requestId,
        result: {
          applied: true, coyoteTrackId: `coyote-${track?.navidromeId}`, path: '/music/a.flac',
          outcome: moods.length ? 'SEMANTIC_LABELS' : 'SEMANTIC_NONE', moods, provider_calls: 0,
        },
      })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(process.env.COYOTE_SOCKET_PATH, resolve);
  });
  server.unref();
  return server;
}
