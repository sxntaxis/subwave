/** SubWave client for Maestro metadata and certified evidence. */
import { createConnection } from 'node:net';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { envStr } from '../../util/env.js';
import { SEMANTIC_MOOD_IDS } from './contract-v2.js';

export interface EditorialTrackLocator {
  navidromeId: string;
  pathHint?: string | null;
  recordingMbid?: string | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  duration?: number | null;
  providerCallBudget?: { id: string; limit: number };
}

export function editorialLocatorFromSong(song: {
  id: string;
  path?: string | null;
  musicBrainzId?: string | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  duration?: number | null;
}, extras: Pick<EditorialTrackLocator, 'providerCallBudget'> = {}): EditorialTrackLocator {
  return {
    navidromeId: song.id,
    pathHint: song.path ?? null,
    recordingMbid: song.musicBrainzId ?? null,
    title: song.title ?? null,
    artist: song.artist ?? null,
    album: song.album ?? null,
    duration: song.duration ?? null,
    ...extras,
  };
}

export const MaestroDecision = z.object({
  id: z.string().min(1).max(248),
  coyoteTrackId: z.string().min(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  outcome: z.enum(['SEMANTIC_LABELS', 'SEMANTIC_NONE', 'UNRESOLVED_INSUFFICIENT_EVIDENCE']),
  moods: z.array(z.enum(SEMANTIC_MOOD_IDS)),
  provenance: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    semantic_run_fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  }).passthrough(),
}).superRefine((decision, context) => {
  if ((decision.outcome === 'SEMANTIC_LABELS') !== (decision.moods.length > 0) ||
      new Set(decision.moods).size !== decision.moods.length) {
    context.addIssue({ code: 'custom', path: ['moods'], message: 'moods do not match the durable outcome' });
  }
});

const Track = z.object({
  track_id: z.string(),
  current_path: z.string(),
  resolution: z.string(),
  file_sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const PatchReceipt = z.object({
  patchId: z.string(),
  state: z.enum(['PENDING', 'PREPARED', 'MATERIALIZED', 'STALE', 'ROLLED_BACK']),
});
const Envelope = z.object({
  version: z.literal(1),
  requestId: z.string(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
const MAX_MESSAGE_BYTES = 1024 * 1024;

export class MaestroRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function usesMaestroSemanticBackend(): boolean {
  const backend = envStr('SUBWAVE_SEMANTIC_BACKEND', 'maestro-luna');
  if (backend === 'coyote') throw new Error('Coyote semantic backend was removed; configure Maestro');
  if (backend !== 'maestro-luna') throw new Error(`unknown semantic backend: ${backend}`);
  return true;
}

export function configuredMaestroSocket(): string {
  const socket = envStr('SUBWAVE_MAESTRO_SOCKET_PATH', '');
  if (!isAbsolute(socket)) throw new MaestroRequestError('MAESTRO_UNAVAILABLE', 'Maestro socket is not configured');
  return socket;
}

async function request(socketPath: string, operation: string, payload: Record<string, unknown>,
                       timeoutMs = 10_000): Promise<unknown> {
  const requestId = randomUUID();
  const frame = `${JSON.stringify({ version: 1, requestId, op: operation, ...payload })}\n`;
  if (Buffer.byteLength(frame) > MAX_MESSAGE_BYTES) throw new Error('Maestro request exceeds 1 MiB');
  const connection = createConnection({ path: socketPath });
  connection.once('connect', () => connection.write(frame));
  const timeout = setTimeout(() => connection.destroy(
    new MaestroRequestError('MAESTRO_UNAVAILABLE', 'Maestro IPC deadline exceeded'),
  ), timeoutMs);
  let received = Buffer.alloc(0);
  try {
    for await (const chunk of connection) {
      received = Buffer.concat([received, chunk]);
      if (received.length > MAX_MESSAGE_BYTES) throw new Error('Maestro response exceeds 1 MiB');
      const newline = received.indexOf(0x0a);
      if (newline < 0) continue;
      const reply = Envelope.parse(JSON.parse(received.subarray(0, newline).toString('utf8')));
      if (reply.requestId !== requestId) throw new Error('Maestro response request ID mismatch');
      if (!reply.ok) throw new MaestroRequestError(
        reply.error?.code ?? 'MAESTRO_ERROR', reply.error?.message ?? 'Maestro request failed',
      );
      return reply.result;
    }
    throw new MaestroRequestError('MAESTRO_UNAVAILABLE', 'Maestro closed the socket before sending a response');
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'ECONNREFUSED', 'EACCES', 'ECONNRESET'].includes(String(error.code))) {
      throw new MaestroRequestError('MAESTRO_UNAVAILABLE', 'Maestro IPC unavailable');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    connection.destroy();
  }
}

export async function handOffMaestroDecision(socketPath: string, decision: z.infer<typeof MaestroDecision>) {
  // Missing evidence is not a decision to erase existing tags.
  if (decision.outcome === 'UNRESOLVED_INSUFFICIENT_EVIDENCE') {
    return { state: 'UNRESOLVED_NO_PATCH' } as const;
  }
  const track = await resolveMaestroTrack(socketPath, { coyoteTrackId: decision.coyoteTrackId });
  if (track.track_id !== decision.coyoteTrackId) throw new Error('Maestro returned a different track ID');
  // The server owns the revision check so a retry of an already accepted
  // decision is still idempotent after its own patch changed the file hash.
  const patchId = `subwave:${decision.id}`;
  const receipt = PatchReceipt.parse(await request(socketPath, 'metadata.patch', {
    patchId,
    trackId: track.track_id,
    sourceSha256: decision.sourceSha256,
    fields: { MOOD: decision.moods },
    provenance: { ...decision.provenance, result_id: decision.id, outcome: decision.outcome },
  }));
  if (receipt.patchId !== patchId) throw new Error('Maestro returned a different patch ID');
  return receipt;
}

export async function resolveMaestroTrack(socketPath: string, locator: Record<string, unknown>) {
  return Track.parse(await request(socketPath, 'track.resolve', { track: locator }));
}

export function readMaestroDiscogs400(socketPath: string, ids: string[], timeoutMs: number): Promise<unknown> {
  return request(socketPath, 'discogs400.read', { ids }, timeoutMs);
}

export async function readMaestroMood(socketPath: string, locator: EditorialTrackLocator) {
  return z.object({
    coyoteTrackId: z.string().min(1), path: z.string(), resolutionAuthority: z.string(),
    moods: z.array(z.enum(SEMANTIC_MOOD_IDS)),
  }).parse(await request(socketPath, 'mood.read', { track: locator }));
}

export async function setMaestroManualMoods(socketPath: string, batchId: string,
                                            tracks: EditorialTrackLocator[], moods: string[]) {
  return z.object({
    jobId: z.string().min(1), updated: z.number().int().nonnegative(),
  }).parse(await request(socketPath, 'mood.manual_set', { batchId, tracks, moods }, 300_000));
}

export const MaestroArrivalFacts = z.object({
  id: z.string().min(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  claimId: z.string().min(1),
  title: z.string(),
  artist: z.string(),
  album: z.string(),
  year: z.string().regex(/^(?:[0-9]{4}|\?)$/),
}).strict();

export async function readMaestroArrivalFacts(socketPath: string, trackId: string, sourceSha256: string) {
  const facts = MaestroArrivalFacts.nullable().parse(await request(
    socketPath, 'arrival.evidence', { trackId, sourceSha256 },
  ));
  if (facts && (facts.id !== trackId || facts.sourceSha256 !== sourceSha256)) {
    throw new Error('Maestro arrival evidence does not match the resolved track revision');
  }
  return facts;
}

export async function readMaestroRevisionFacts(socketPath: string, trackId: string, sourceSha256: string, manualOverride?: number) {
  const facts = MaestroArrivalFacts.nullable().parse(await request(
    socketPath, 'revision.evidence', { trackId, sourceSha256, ...(manualOverride !== undefined && { manualOverride }) },
  ));
  if (facts && (facts.id !== trackId || facts.sourceSha256 !== sourceSha256)) {
    throw new Error('Maestro revision evidence does not match the resolved track');
  }
  return facts;
}

export async function maestroDecisionStatus(socketPath: string, decision: z.infer<typeof MaestroDecision>) {
  const override = decision.provenance.manual_override as { epoch?: unknown } | undefined;
  return z.object({
    state: z.enum(['ABSENT', 'PENDING', 'PREPARED', 'MATERIALIZED', 'STALE', 'ROLLED_BACK', 'MANUAL_PROTECTED']),
    current: z.boolean(),
  }).parse(await request(socketPath, 'metadata.status', {
    patchId: `subwave:${decision.id}`, trackId: decision.coyoteTrackId,
    ...(override && { manualOverride: override.epoch }),
  }));
}

export async function maestroManualEpoch(socketPath: string, trackId: string) {
  return z.object({ epoch: z.number().int().nonnegative(), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/) })
    .parse(await request(socketPath, 'metadata.manual_epoch', { trackId }));
}
