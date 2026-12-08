// Deployment supplies the qualified worker interpreter and private paths.
// No model download, fallback, media mount or activation is performed here.
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Clap2EncoderClient } from './clap2-encoder-client.js';

export function clap2EncoderOptions(env: NodeJS.ProcessEnv) {
  const socket = env.SUBWAVE_CLAP2_SOCKET;
  if (socket !== undefined) {
    if (!isAbsolute(socket) || !env.SUBWAVE_CLAP2_COMPLETE_ROOT || !isAbsolute(env.SUBWAVE_CLAP2_COMPLETE_ROOT)) return null;
    return { executable: process.execPath, args: [fileURLToPath(new URL('../../scripts/clap2/encoder_socket_relay.mjs', import.meta.url)), socket], env: {}, idleMs: 300_000 };
  }
  const executable = env.SUBWAVE_CLAP2_PYTHON;
  const worker = env.SUBWAVE_CLAP2_WORKER;
  const root = env.SUBWAVE_CLAP2_COMPLETE_ROOT;
  const snapshot = env.SUBWAVE_CLAP2_SNAPSHOT;
  if (!executable || !worker || !root || !snapshot || ![executable,worker,root,snapshot].every(isAbsolute)) return null;
  return { executable, args: [worker], env: { ...env }, idleMs: 300_000 };
}
let shared: Clap2EncoderClient | null = null;
export function getClap2RuntimeEncoder() {
  const options = clap2EncoderOptions(process.env);
  if (!options) return null;
  return shared ??= new Clap2EncoderClient(options);
}
export function closeClap2RuntimeEncoder() { shared?.close(); shared = null; }
