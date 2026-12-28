// A private stdio-to-Unix-socket bridge. The existing encoder client retains
// all correlation, generation, deadline, response-size and cancellation checks.
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
const [path, ...extra] = process.argv.slice(2);
if (!path || !isAbsolute(path) || extra.length) process.exit(2);
const socket = createConnection({ path });
function fail() { socket.destroy(); process.exitCode = 1; process.stdin.destroy(); }
socket.once('error', fail);
process.stdin.once('error', fail);
process.stdout.once('error', fail);
socket.once('connect', () => {
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.once('close', () => { process.stdin.destroy(); });
