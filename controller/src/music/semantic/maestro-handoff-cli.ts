import { stdin, stdout } from 'node:process';
import { envStr } from '../../util/env.js';
import { handOffMaestroDecision, MaestroDecision } from './maestro-handoff.js';

const socket = envStr('SUBWAVE_MAESTRO_SOCKET_PATH', '');
if (!socket) throw new Error('SUBWAVE_MAESTRO_SOCKET_PATH is required');
let raw = '';
stdin.setEncoding('utf8');
for await (const chunk of stdin) {
  raw += chunk;
  if (Buffer.byteLength(raw) > 1024 * 1024) throw new Error('semantic decision exceeds 1 MiB');
}
const decision = MaestroDecision.parse(JSON.parse(raw));
stdout.write(`${JSON.stringify(await handOffMaestroDecision(socket, decision))}\n`);
