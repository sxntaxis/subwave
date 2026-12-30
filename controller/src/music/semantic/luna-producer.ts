/** SubWave-owned Luna decisions and replay to Maestro, with no Coyote IPC. */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { config } from '../../config.js';
import { envStr } from '../../util/env.js';
import { SemanticInputTrackSchema, sha256Text, stableJson, type SemanticTrackResult } from './contract-v2.js';
import { decodeLuna, LunaError, lunaProvenance, makeCodexInvoke, moodAiEnabled, runLunaBatch, type LunaInvoke } from './luna-codex.js';
import {
  handOffMaestroDecision, MaestroArrivalFacts, MaestroDecision, maestroDecisionStatus, maestroManualEpoch, readMaestroRevisionFacts,
  resolveMaestroTrack, usesMaestroSemanticBackend,
} from './maestro-handoff.js';

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const RenderedInput = SemanticInputTrackSchema.extend({ evidence: z.string() });
const Bundle = z.object({
  renderer: z.literal('semantic-evidence-renderer-2.1.1'),
  tracks: z.array(z.object({
    id: z.string().min(1),
    sourceSha256: Sha256,
    identity: z.enum(['ACCEPTED', 'BLOCKED_IDENTITY_CONFLICT']),
    rendered: z.string().max(65_536),
  }).strict()),
}).strict();
type Locator = { navidromeId: string; pathHint?: string | null; recordingMbid?: string | null };
type Budget = { id: string; limit: number };
type Decision = z.infer<typeof MaestroDecision>;
type Entry = z.infer<typeof Bundle>['tracks'][number] & { arrivalClaimId?: string };
type Resolved = Awaited<ReturnType<typeof resolveMaestroTrack>>;
type Prepared = { track: Resolved; input: Entry; key: string; prior?: Decision };
type Retag = { operation: string };

type Result = {
  applied: boolean;
  coyoteTrackId: string;
  path: string;
  resolutionAuthority: string;
  outcome: string;
  moods: string[];
  resultId?: string;
  reused?: boolean;
  writerStatus?: string;
  provider_calls: number;
};

function openStore(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error('Luna decisions require a private, non-symlink state directory');
  }
  const db = new Database(join(directory, 'luna-decisions.sqlite3'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, result TEXT NOT NULL, raw TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS arrival_evidence (track_id TEXT PRIMARY KEY, facts TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS revision_evidence (
      sequence INTEGER PRIMARY KEY, track_id TEXT NOT NULL, source_sha256 TEXT NOT NULL, facts TEXT NOT NULL,
      UNIQUE(track_id, source_sha256)
    );
    CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_budgets (id TEXT PRIMARY KEY, cap INTEGER NOT NULL, used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_turns (
      id INTEGER PRIMARY KEY, batch_id TEXT NOT NULL, budget_id TEXT, requested_at INTEGER NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS retag_requests (
      operation TEXT PRIMARY KEY, track_id TEXT NOT NULL, source_sha256 TEXT NOT NULL, epoch INTEGER NOT NULL
    );
  `);
  return db;
}

function loadEvidence(path: string, expected: string) {
  const bytes = readFileSync(path, 'utf8');
  if (sha256Text(bytes) !== expected) throw new Error('Luna evidence bundle SHA-256 mismatch');
  const { tracks } = Bundle.parse(JSON.parse(bytes));
  const evidence = new Map<string, Entry>();
  for (const track of tracks) {
    if (evidence.has(track.id) || RenderedInput.parse(JSON.parse(track.rendered)).id !== track.id) {
      throw new Error('Luna evidence bundle contains duplicate or conflicting IDs');
    }
    evidence.set(track.id, track);
  }
  return evidence;
}

export function renderArrival(facts: z.infer<typeof MaestroArrivalFacts>): Entry {
  const { id, title, artist, album, year } = facts;
  // The frozen renderer's common core, with no historical, provider, or
  // measured evidence asserted for a first admission.
  const evidence = [
    '[Common core — historical facts compacted]',
    'identity_status=MAESTRO_CANONICAL_ARRIVAL',
    'identity_confidence=UNKNOWN',
    'reconciliation=UNKNOWN',
    'readiness=PROMPT_BASIC',
    `artist=${artist}`, `title=${title}`, `album=${album}`, `year=${year}`, 'genres=',
    'lyrics_status=UNKNOWN,text_available=False,instrumental_state=UNKNOWN,source=UNKNOWN,confidence=UNKNOWN',
  ].join('\n');
  return {
    id, sourceSha256: facts.sourceSha256, arrivalClaimId: facts.claimId, identity: 'ACCEPTED',
    rendered: stableJson({ id, title, artist, album, year, genres: [], evidence }),
  };
}

export function openLunaProducer(options: {
  socketPath: string; evidencePath?: string; evidenceSha256?: string; directory: string; executable: string;
  automaticArrivalEvidence?: boolean;
}, dependencies: {
  resolve?: typeof resolveMaestroTrack;
  handoff?: typeof handOffMaestroDecision;
  invoke?: LunaInvoke;
  status?: typeof maestroDecisionStatus;
  revision?: typeof readMaestroRevisionFacts;
} = {}) {
  if (options.evidencePath && !options.evidenceSha256) throw new Error('Luna evidence bundle requires a SHA-256');
  const evidence = options.evidencePath ? loadEvidence(options.evidencePath, options.evidenceSha256!) : new Map<string, Entry>();
  const db = openStore(options.directory);
  const resolve = dependencies.resolve ?? resolveMaestroTrack;
  const deliver = dependencies.handoff ?? handOffMaestroDecision;
  const invoke = dependencies.invoke ?? makeCodexInvoke(options.executable, options.directory);
  const statusOf = dependencies.status ?? maestroDecisionStatus;
  const readRevision = dependencies.revision ?? readMaestroRevisionFacts;
  const get = db.prepare('SELECT result FROM decisions WHERE id=?');
  const save = db.prepare('INSERT INTO decisions VALUES (?,?,?)');
  const getArrival = db.prepare('SELECT facts FROM arrival_evidence WHERE track_id=?');
  const latestRevision = db.prepare('SELECT facts FROM revision_evidence WHERE track_id=? ORDER BY sequence DESC LIMIT 1');
  const getRevision = db.prepare('SELECT facts FROM revision_evidence WHERE track_id=? AND source_sha256=?');
  const saveRevision = db.prepare('INSERT OR IGNORE INTO revision_evidence(track_id,source_sha256,facts) VALUES (?,?,?)');
  const claim = db.prepare(`INSERT INTO claims VALUES (?,?,?)
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner, expires=excluded.expires WHERE claims.expires<=?`);
  const release = db.prepare('DELETE FROM claims WHERE owner=?');
  const reserve = db.transaction((owner: string, budget?: Budget) => {
    if (budget) {
      db.prepare('INSERT OR IGNORE INTO provider_budgets VALUES (?,?,0)').run(budget.id, budget.limit);
      if (!db.prepare('UPDATE provider_budgets SET used=used+1 WHERE id=? AND cap=? AND used<cap').run(
        budget.id, budget.limit,
      ).changes) throw new LunaError('LUNA_PROVIDER_BUDGET_EXHAUSTED', 'Luna provider budget exhausted or changed');
    }
    return db.prepare("INSERT INTO provider_turns VALUES (NULL,?,?,?,'RESERVED')")
      .run(owner, budget?.id ?? null, Date.now()).lastInsertRowid;
  });
  const finish = db.prepare('UPDATE provider_turns SET status=? WHERE id=?');
  const getRetag = db.prepare('SELECT track_id,source_sha256,epoch FROM retag_requests WHERE operation=?');
  const saveRetag = db.prepare('INSERT OR IGNORE INTO retag_requests VALUES (?,?,?,?)');

  function decision(key: string) {
    const row = get.get(key) as { result: string } | undefined;
    return row ? MaestroDecision.parse(JSON.parse(row.result)) : undefined;
  }

  function previousInput(track: Resolved): Entry | undefined {
    const pinned = evidence.get(track.track_id);
    if (pinned) return pinned;
    const legacy = (getArrival.get(track.track_id) as { facts: string } | undefined)?.facts;
    if (legacy) {
      const facts = MaestroArrivalFacts.parse(JSON.parse(legacy));
      saveRevision.run(facts.id, facts.sourceSha256, legacy);
    }
    const row = latestRevision.get(track.track_id) as { facts: string } | undefined;
    return row ? renderArrival(MaestroArrivalFacts.parse(JSON.parse(row.facts))) : undefined;
  }

  async function currentInput(track: Resolved, manualOverride?: number): Promise<Entry | undefined> {
    if (!options.automaticArrivalEvidence) return undefined;
    const row = getRevision.get(track.track_id, track.file_sha256) as { facts: string } | undefined;
    if (row) return renderArrival(MaestroArrivalFacts.parse(JSON.parse(row.facts)));
    const facts = await readRevision(options.socketPath, track.track_id, track.file_sha256, manualOverride);
    if (!facts) return undefined;
    saveRevision.run(facts.id, facts.sourceSha256, JSON.stringify(facts));
    const stored = getRevision.get(track.track_id, track.file_sha256) as { facts: string };
    return renderArrival(MaestroArrivalFacts.parse(JSON.parse(stored.facts)));
  }

  async function batch(locators: Locator[], budget?: Budget, signal?: AbortSignal, retag?: Retag) {
    if (!locators.length || locators.length > 24) throw new Error('Luna requires 1–24 locators per batch');
    if (retag && (locators.length !== 1 || !/^[A-Za-z0-9_.:-]{1,128}$/.test(retag.operation))) {
      throw new Error('explicit Retag requires a bounded single-track operation ID');
    }
    const tracks = await Promise.all(locators.map(locator => resolve(options.socketPath, locator)));
    const ids = tracks.map(track => track.track_id);
    let override: { epoch: number; operation: string } | undefined;
    if (retag) {
      let saved = getRetag.get(retag.operation) as { track_id: string; source_sha256: string; epoch: number } | undefined;
      if (!saved) {
        const context = await maestroManualEpoch(options.socketPath, tracks[0].track_id);
        if (context.sourceSha256 !== tracks[0].file_sha256) throw new Error('Retag revision changed during authorization');
        saveRetag.run(retag.operation, tracks[0].track_id, context.sourceSha256, context.epoch);
        saved = getRetag.get(retag.operation) as typeof saved;
      }
      if (!saved || saved.track_id !== tracks[0].track_id) throw new Error('Retag operation belongs to another track');
      override = { epoch: saved.epoch, operation: retag.operation };
    }
    if (new Set(ids).size !== ids.length) throw new Error('IDENTITY_DUPLICATE: Maestro returned duplicate IDs');
    const results = new Map<string, Result>();
    const todo: Prepared[] = [];
    const owner = randomUUID();
    const base = (track: Resolved): Result => ({
      applied: false, coyoteTrackId: track.track_id, path: track.current_path, resolutionAuthority: track.resolution,
      outcome: 'SEMANTIC_PROCESSING_FAILURE', moods: [], provider_calls: 0,
    });
    try {
      for (const track of tracks) {
        let input = previousInput(track);
        try {
        if (retag) {
          const saved = getRetag.get(retag.operation) as { source_sha256: string };
          const stored = getRevision.get(track.track_id, saved.source_sha256) as { facts: string } | undefined;
          const pinned = evidence.get(track.track_id);
          input = stored ? renderArrival(MaestroArrivalFacts.parse(JSON.parse(stored.facts)))
            : pinned?.sourceSha256 === saved.source_sha256 ? pinned : undefined;
          if (!input && track.file_sha256 === saved.source_sha256) input = await currentInput(track, override?.epoch);
        } else if (options.automaticArrivalEvidence && input) {
          const oldKey = sha256Text(`${lunaProvenance(input).semantic_run_fingerprint}:${input.sourceSha256}`);
          const prior = decision(oldKey);
          if (prior) {
            const status = await statusOf(options.socketPath, prior);
            if (status.state === 'MANUAL_PROTECTED') {
              results.set(track.track_id, { ...base(track), outcome: 'LUNA_MANUAL_PROTECTED' });
              continue;
            }
            if (!evidence.has(track.track_id) && input.sourceSha256 !== track.file_sha256 &&
                !(['PENDING', 'PREPARED'].includes(status.state) || (status.state === 'MATERIALIZED' && status.current))) {
              input = await currentInput(track);
            }
          } else if (!evidence.has(track.track_id) && input.sourceSha256 !== track.file_sha256) {
            input = await currentInput(track);
          }
        } else if (!input) {
          input = await currentInput(track);
        }
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'MANUAL_PROTECTED') {
            results.set(track.track_id, { ...base(track), outcome: 'LUNA_MANUAL_PROTECTED' });
            continue;
          }
          throw error;
        }
        if (!input || input.identity !== 'ACCEPTED') {
          results.set(track.track_id, { ...base(track), outcome: input?.identity ?? 'LUNA_EVIDENCE_UNAVAILABLE' });
          continue;
        }
        const fingerprint = lunaProvenance(input).semantic_run_fingerprint;
        const key = sha256Text(`${fingerprint}:${input.sourceSha256}${override ? `:retag:${override.operation}:${override.epoch}` : ''}`);
        const prior = decision(key);
        if (!prior && input.sourceSha256 !== track.file_sha256) {
          results.set(track.track_id, { ...base(track), outcome: 'LUNA_EVIDENCE_STALE' });
          continue;
        }
        if (!prior && options.automaticArrivalEvidence && !evidence.has(track.track_id)) {
          let facts;
          try {
            facts = await readRevision(options.socketPath, track.track_id, track.file_sha256, override?.epoch);
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'MANUAL_PROTECTED') {
              results.set(track.track_id, { ...base(track), outcome: 'LUNA_MANUAL_PROTECTED' });
              continue;
            }
            throw error;
          }
          if (!facts || stableJson(renderArrival(facts)) !== stableJson(input)) {
            results.set(track.track_id, { ...base(track), outcome: 'LUNA_EVIDENCE_STALE' });
            continue;
          }
        }
        if (!prior) {
          const now = Date.now();
          // Four 120s turns plus a margin. Never start a second overlapping claim.
          if (!claim.run(key, owner, now + 540_000, now).changes) {
            results.set(track.track_id, { ...base(track), outcome: 'LUNA_DECISION_IN_PROGRESS' });
            continue;
          }
        }
        todo.push({ track, input, key, prior: prior ?? decision(key) });
      }
      const fresh = new Map(todo.filter(item => !item.prior).map(item => [item.track.track_id, item]));
      const provider = await runLunaBatch([...fresh.values()].map(item => item.input), async inputs => {
        signal?.throwIfAborted();
        const turn = reserve.immediate(owner, budget);
        try {
          const response = await invoke(inputs, signal);
          finish.run(response !== null ? 'REPLIED' : 'NO_VALID_FRAME', turn);
          return response;
        } catch (error) {
          finish.run(error instanceof LunaError ? error.code : 'FAILED', turn);
          throw error;
        }
      }, (raw: SemanticTrackResult, observation) => {
        const item = fresh.get(raw.id)!;
        const value: Decision = {
          id: item.key, coyoteTrackId: raw.id, sourceSha256: item.input.sourceSha256,
          ...decodeLuna(raw), provenance: {
            ...lunaProvenance(item.input),
            ...observation,
            ...(override && { manual_override: override }),
            ...(item.input.arrivalClaimId && {
              evidence_kind: 'MAESTRO_ARRIVAL_BASIC', admission_claim_id: item.input.arrivalClaimId,
            }),
          },
        };
        save.run(item.key, JSON.stringify(value), JSON.stringify(raw));
      });
      for (const { track, key, prior } of todo) {
        const value = prior ?? decision(key);
        if (!value) {
          results.set(track.track_id, { ...base(track), provider_calls: provider.codexTurns });
          continue;
        }
        if (options.automaticArrivalEvidence) {
          const status = await statusOf(options.socketPath, value);
          if (status.state === 'MANUAL_PROTECTED') {
            results.set(track.track_id, { ...base(track), outcome: 'LUNA_MANUAL_PROTECTED' });
            continue;
          }
        }
        const result = {
          ...base(track), outcome: value.outcome, moods: value.moods, resultId: value.id,
          reused: !!prior, provider_calls: prior ? 0 : provider.codexTurns,
        };
        try {
          const receipt = await deliver(options.socketPath, value);
          const status = options.automaticArrivalEvidence ? await statusOf(options.socketPath, value) : null;
          if (status?.state === 'MANUAL_PROTECTED') {
            results.set(track.track_id, { ...base(track), outcome: 'LUNA_MANUAL_PROTECTED' });
          } else if (status?.state === 'MATERIALIZED' && !status.current) {
            results.set(track.track_id, { ...result, applied: false, writerStatus: 'STALE' });
          } else {
            results.set(track.track_id, { ...result, applied: receipt.state === 'MATERIALIZED', writerStatus: receipt.state });
          }
        } catch {
          // Never discard or recompute a decided result on a handoff error.
          results.set(track.track_id, { ...result, writerStatus: 'HANDOFF_PENDING' });
        }
      }
      return {
        expectedIds: ids, returnedIds: ids, codexTurns: provider.codexTurns,
        integrityRetries: provider.integrityRetries, rescueTurns: provider.rescueTurns,
        tracks: ids.map(id => results.get(id)!),
      };
    } finally {
      release.run(owner);
    }
  }
  return { batch, close: () => db.close() };
}

export function configuredLunaProducer() {
  if (!usesMaestroSemanticBackend()) return null;
  if (!moodAiEnabled()) return null; // postponed: no producer, so no Codex path
  const socketPath = envStr('SUBWAVE_MAESTRO_SOCKET_PATH', '');
  const evidencePath = envStr('SUBWAVE_LUNA_EVIDENCE_PATH', '');
  const evidenceSha256 = envStr('SUBWAVE_LUNA_EVIDENCE_SHA256', '');
  const executable = envStr('SUBWAVE_LUNA_CODEX_PATH', '');
  if (![socketPath, executable].every(isAbsolute) || ((evidencePath || evidenceSha256) &&
      (!isAbsolute(evidencePath) || !Sha256.safeParse(evidenceSha256).success))) {
    throw new Error('maestro-luna requires absolute socket and Codex paths; optional bundles require an absolute path and SHA-256');
  }
  return openLunaProducer({ socketPath, evidencePath, evidenceSha256, executable,
    automaticArrivalEvidence: true, directory: join(config.stateDir, 'maestro-luna') });
}
