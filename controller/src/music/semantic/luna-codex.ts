/** The Luna v1.22-b24 contract, independent of Coyote's ledger and file writer. */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CONTRACT_VERSION, EXPECTED_CONTRACT_SHA256, EXPECTED_PROMPT_STATIC_SHA256,
  EXPECTED_RENDERER_SHA256, EXPECTED_SCHEMA_SHA256, RENDERER_VERSION, SCHEMA_VERSION,
  SEMANTIC_MODEL, SEMANTIC_MOODS, SEMANTIC_MOOD_IDS, sha256Text, stableJson,
  type SemanticTrackResult,
} from './contract-v2.js';
import { validateSemanticContract } from './canonical-contract.js';
import { assertFrozenPrompt, PROMPT_STATIC } from './prompt-v2.js';
import { envEnum } from '../../util/env.js';

export class LunaError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export type LunaInput = { id: string; rendered: string };
export type LunaModelObservation = {
  requested_model: typeof SEMANTIC_MODEL;
  observed_model: null;
  model_verification: 'UNVERIFIED_CODEX_EXEC_JSONL' | 'UNVERIFIED_INJECTED_TRANSPORT';
};
export type LunaInvoke = (items: readonly LunaInput[], signal?: AbortSignal) =>
  Promise<unknown[] | { rows: unknown[]; observation: LunaModelObservation } | null>;

function unverifiedModel(source: LunaModelObservation['model_verification']): LunaModelObservation {
  return { requested_model: SEMANTIC_MODEL, observed_model: null, model_verification: source };
}

export function lunaProvenance(input: LunaInput) {
  const material = {
    semantic_input_sha256: sha256Text(`[${input.rendered}]`),
    provider: 'codex-chatgpt', model: SEMANTIC_MODEL, temperature: 0, reasoning: 'low',
    contract_sha256: EXPECTED_CONTRACT_SHA256, prompt_static_sha256: EXPECTED_PROMPT_STATIC_SHA256,
    schema_sha256: EXPECTED_SCHEMA_SHA256, renderer_sha256: EXPECTED_RENDERER_SHA256,
    renderer_version: RENDERER_VERSION, decoder_version: 'semantic-decoder-v2',
    schema_version: SCHEMA_VERSION, semantic_experiment_version: 'v1.22-luna-b24',
  };
  // Coyote fingerprints the Python JSON representation of 0.0, not 0.
  const fingerprint = sha256Text(stableJson(material).replace('"temperature":0}', '"temperature":0.0}'));
  return { ...material, contract_version: CONTRACT_VERSION, semantic_run_fingerprint: fingerprint };
}

export function decodeLuna(result: SemanticTrackResult) {
  const moods = SEMANTIC_MOOD_IDS.filter((_, index) => result.m[SEMANTIC_MOODS[index]][0] === 'Y');
  const outcome = moods.length ? 'SEMANTIC_LABELS' as const
    : result.e === 'I' ? 'UNRESOLVED_INSUFFICIENT_EVIDENCE' as const : 'SEMANTIC_NONE' as const;
  return { outcome, moods };
}

function outputSchema(count: number) {
  const constString = (value: string) => ({ type: 'string', const: value });
  const list = (size: number, prefixItems: object[], items: object) =>
    ({ type: 'array', prefixItems, items, minItems: size, maxItems: size });
  const judgment = { anyOf: [
    list(1, [constString('N')], constString('N')),
    list(1, [constString('U')], constString('U')),
    list(2, [constString('Y'), { type: 'string', enum: ['S', 'M', 'W'] }],
      { type: 'string', enum: ['Y', 'S', 'M', 'W'] }),
  ] };
  const gates = { type: 'string', enum: ['Y', 'N', 'U'] };
  const row = { type: 'object', additionalProperties: false, required: ['id', 'e', 'm', 'b'], properties: {
    id: { type: 'string', minLength: 1 }, e: { enum: ['S', 'I'] },
    m: { type: 'object', additionalProperties: false, required: SEMANTIC_MOODS,
      properties: Object.fromEntries(SEMANTIC_MOODS.map(mood => [mood, judgment])) },
    b: { type: 'array', items: gates, minItems: 3, maxItems: 3 },
  } };
  return { type: 'object', additionalProperties: false, required: ['results'],
    properties: { results: { type: 'array', items: row, minItems: count, maxItems: count } } };
}

/** The mood-by-AI switch. Off by default: postponed, and nothing may reach Codex.
 * Set MAESTRO_MOOD_AI=on to enable it. Every automatic, retry, scheduled and retag path
 * reaches Codex only through makeCodexInvoke, which checks this first. */
export const MOOD_AI_ENV = 'MAESTRO_MOOD_AI';
export function moodAiEnabled(): boolean {
  return envEnum(MOOD_AI_ENV, ['on', 'off'] as const, 'off') === 'on';
}
export function assertMoodAi(): void {
  if (!moodAiEnabled()) throw new LunaError('MOOD_AI_POSTPONED', `mood por IA postergado (${MOOD_AI_ENV} no está en on)`);
}

export function makeCodexInvoke(executable: string, stateDirectory: string): LunaInvoke {
  return async (items, signal) => {
    assertMoodAi();
    assertFrozenPrompt();
    const work = await mkdtemp(join(stateDirectory, 'luna-turn-'));
    const schema = join(work, 'schema.json');
    const final = join(work, 'final.json');
    try {
      await writeFile(schema, JSON.stringify(outputSchema(items.length)), { mode: 0o600 });
      const prompt = `${PROMPT_STATIC}\n\nINPUT TRACKS:\n[${items.map(item => item.rendered).join(',')}]`;
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = execFile(executable, [
          'exec', '--ephemeral', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
          '--sandbox', 'read-only', '--model', SEMANTIC_MODEL, '-c', 'model_reasoning_effort="low"',
          '--output-schema', schema, '--output-last-message', final, '--cd', work, '-',
        ], { timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024, signal }, (error, output, stderr) => {
          if (!error) return resolve(output);
          if (signal?.aborted) return reject(signal.reason);
          if (/\busage limit\b|\bquota\b|\brate limit\b/i.test(stderr)) {
            return reject(new LunaError('LUNA_USAGE_LIMIT', 'PAUSED_LUNA_USAGE_LIMIT_RESUME_SAFE'));
          }
          if (error.code === 'ENOENT' || error.code === 'EACCES') {
            return reject(new LunaError('LUNA_UNAVAILABLE', 'configured Codex executable is unavailable'));
          }
          resolve('');
        });
        child.stdin?.on('error', () => { /* execFile reports the exit */ });
        child.stdin?.end(prompt);
      });
      if (!stdout.trim()) return null;
      try {
        const events = stdout.trim().split('\n').map(line => JSON.parse(line) as { type?: string; item?: { type?: string } });
        if (events.some(event => /tool|command/i.test(`${event.type ?? ''} ${event.item?.type ?? ''}`))) return null;
        if (events.filter(event => event.type === 'turn.completed').length !== 1 ||
            events.some(event => event.type === 'turn.failed')) return null;
        const message = JSON.parse(await readFile(final, 'utf8')) as { results?: unknown };
        // Codex exec's documented JSONL events do not attest the model that
        // answered. In particular, never treat agent text or extra fields as
        // provider attestation. Keep the requested model separate.
        return Array.isArray(message.results)
          ? { rows: message.results, observation: unverifiedModel('UNVERIFIED_CODEX_EXEC_JSONL') } : null;
      } catch {
        return null;
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  };
}

/** Coyote's three ordered full attempts, then one sorted rescue for unresolved IDs. */
export async function runLunaBatch(items: LunaInput[], invoke: LunaInvoke,
                                   accepted?: (row: SemanticTrackResult, observation: LunaModelObservation) => void) {
  const pending = new Set(items.map(item => item.id));
  if (pending.size !== items.length || items.length > 24) throw new Error('invalid Luna batch');
  const results = new Map<string, SemanticTrackResult>();
  let codexTurns = 0;
  let integrityRetries = 0;
  let rescueTurns = 0;
  async function attempt(batch: LunaInput[]) {
    codexTurns += 1;
    const reply = await invoke(batch);
    const rows = Array.isArray(reply) ? reply : reply?.rows;
    const observation = !reply || Array.isArray(reply)
      ? unverifiedModel('UNVERIFIED_INJECTED_TRANSPORT') : reply.observation;
    if (!rows || rows.length !== batch.length ||
        rows.some((row, index) => (row as { id?: unknown } | null)?.id !== batch[index].id)) return false;
    for (const row of rows) {
      const validation = validateSemanticContract(row);
      if (validation.semanticValid && validation.result && pending.delete(validation.result.id)) {
        accepted?.(validation.result, observation);
        results.set(validation.result.id, validation.result);
      }
    }
    return true;
  }
  for (let count = 0; count < 3 && pending.size; count += 1) {
    if (!await attempt(items)) integrityRetries += 1;
  }
  if (pending.size) {
    rescueTurns = 1;
    const rescue = items.filter(item => pending.has(item.id)).sort((a, b) => a.id < b.id ? -1 : Number(a.id !== b.id));
    await attempt(rescue);
  }
  return { results, codexTurns, integrityRetries, rescueTurns };
}
