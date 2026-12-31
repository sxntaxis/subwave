import * as db from '../library-db.js';
import { SEMANTIC_MODEL, SEMANTIC_PROMPT_HASH, SEMANTIC_MOOD_IDS, SEMANTIC_SOURCE } from '../semantic/contract-v2.js';
import type { WalkedSongLocator } from './flags.js';
import { reportProgress } from '../tagger-progress.js';
import { logEvent } from './log.js';
import { config } from '../../config.js';
import { configuredLunaProducer } from '../semantic/luna-producer.js';
import { assertMoodAi, moodAiEnabled } from '../semantic/luna-codex.js';
import { LunaError } from '../semantic/luna-codex.js';
import {
  configuredMaestroSocket, editorialLocatorFromSong, readMaestroMood, setMaestroManualMoods, usesMaestroSemanticBackend,
  EditorialTrackLocator, MaestroRequestError,
} from '../semantic/maestro-handoff.js';

export const SEMANTIC_PROVIDER_CALL_CAP = 110;

export function legacyProviderCapReached(
  providerCallBudget: { id: string; limit: number } | undefined,
  providerGenerations: number,
): boolean {
  return providerCallBudget === undefined && providerGenerations >= SEMANTIC_PROVIDER_CALL_CAP;
}

export interface SemanticTagStats {
  total: number;
  processed: number;
  labels: number;
  none: number;
  unresolved: number;
  reused: number;
  providerGenerations: number;
  failures: number;
  pendingMaterialization?: number;
}

type CanonicalSemanticResult = {
  outcome: 'SEMANTIC_LABELS' | 'SEMANTIC_NONE' | 'UNRESOLVED_INSUFFICIENT_EVIDENCE';
  moods?: string[];
};

function orderedMoods(values: string[]): string[] {
  const present = new Set(values);
  return SEMANTIC_MOOD_IDS.filter(mood => present.has(mood));
}

/** Persist the complete V1.21 currentness state for every durable outcome. */
export function persistCanonicalSemanticResult(id: string, result: CanonicalSemanticResult): 'labels' | 'none' | 'unresolved' {
  const moods = result.outcome === 'UNRESOLVED_INSUFFICIENT_EVIDENCE'
    ? []
    : orderedMoods(result.moods || []);
  const energy = db.getTrack(id)?.energy ?? null;
  db.upsertTrackTags(id, {
    moods,
    energy,
    source: SEMANTIC_SOURCE,
    confidence: null,
    promptHash: SEMANTIC_PROMPT_HASH,
    model: SEMANTIC_MODEL,
  });
  if (result.outcome === 'UNRESOLVED_INSUFFICIENT_EVIDENCE') return 'unresolved';
  return moods.length ? 'labels' : 'none';
}

export async function retagSemanticTrack(locator: EditorialTrackLocator, operation: string) {
  assertMoodAi(); // postponed: no Retag reaches Coyote or Codex while off
  const producer = configuredLunaProducer();
  if (!producer) throw new MaestroRequestError('MAESTRO_UNAVAILABLE', 'Maestro semantic producer is unavailable');
  try {
    const semantic = (await producer.batch([locator], undefined, undefined, { operation })).tracks[0];
    return { semantic, maestro: true as const };
  } finally {
    producer.close();
  }
}

export async function readEditorialMoods(locator: EditorialTrackLocator) {
  usesMaestroSemanticBackend();
  return readMaestroMood(configuredMaestroSocket(), {
    navidromeId: locator.navidromeId,
    pathHint: locator.pathHint,
    recordingMbid: locator.recordingMbid,
    title: locator.title,
    artist: locator.artist,
    album: locator.album,
    duration: locator.duration,
  });
}

export async function writeEditorialMoods(batchId: string, locators: EditorialTrackLocator[], moods: string[]) {
  usesMaestroSemanticBackend();
  const stable = locators.map(({ navidromeId, pathHint, recordingMbid, title, artist, album, duration }) => ({
    navidromeId, pathHint, recordingMbid, title, artist, album, duration,
  }));
  return setMaestroManualMoods(configuredMaestroSocket(), batchId, stable, moods);
}

export async function runBoundedWorkers<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
  shouldStop?: () => boolean,
): Promise<void> {
  let cursor = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted || shouldStop?.()) return;
      const index = cursor++;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), Math.max(1, items.length)) }, run));
}

export async function semanticTagIds(
  ids: string[],
  songs: Map<string, WalkedSongLocator>,
  options: { signal?: AbortSignal; providerCallBudget?: { id: string; limit: number }; legacyProviderCap?: boolean } = {},
): Promise<SemanticTagStats> {
  const stats: SemanticTagStats = {
    total: ids.length,
    processed: 0, labels: 0, none: 0, unresolved: 0, reused: 0, providerGenerations: 0, failures: 0,
  };
  reportProgress({
    phase: 'semantic',
    label: 'Canonical semantic mood tagging',
    done: 0,
    total: ids.length,
    semantic: { labels: 0, none: 0, unresolved: 0, reused: 0, providerGenerations: 0, failures: 0 },
  });

  // Postponed: while the mood-by-AI switch is off, no cohort is sent anywhere.
  if (!moodAiEnabled()) return stats;

  if (new Set(ids).size !== ids.length) {
    throw new Error('SEMANTIC_DUPLICATE_TRACK: cohort contains duplicate track IDs');
  }

  let providerCapLogged = false;
  let systemicTimeout = false;
  let usageLimitPaused = false;
  let budgetExhausted = false;
  const batches = Array.from({ length: Math.ceil(ids.length / 24) }, (_, index) => ids.slice(index * 24, index * 24 + 24));
  const producer = configuredLunaProducer();
  if (!producer) throw new MaestroRequestError('MAESTRO_UNAVAILABLE', 'Maestro semantic producer is unavailable');
  await runBoundedWorkers(batches, config.semantic.concurrency, async (cohort) => {
    if (systemicTimeout) return;
    // A track missing from the walk costs only itself, never its batch.
    const batch = cohort.filter((id) => songs.has(id));
    for (const id of cohort) if (!songs.has(id)) { stats.failures += 1; stats.processed += 1; logEvent('warning', `Semantic mood tagging skipped ${id}: locator was not present in the live walk`); }
    if (!batch.length) return;
    const locators = batch.map((id) => ({ id, song: songs.get(id) }));
    try {
      const batchLocators = locators.map(({ song }) => editorialLocatorFromSong(
        song!, { providerCallBudget: options.providerCallBudget },
      ));
      const response = await producer.batch(batchLocators, options.providerCallBudget, options.signal);
      if (response.tracks.length !== batch.length || JSON.stringify(response.expectedIds) !== JSON.stringify(response.returnedIds) || response.tracks.some((result, index) => result.coyoteTrackId !== response.expectedIds[index])) {
        throw new Error('BATCH_INTEGRITY_FAILURE: Coyote returned incomplete or reordered Luna results');
      }
      if (!Number.isInteger(response.codexTurns) || response.codexTurns < 0) {
        throw new Error('CODEX_ACCOUNTING_FAILURE: Coyote did not return an exact codex turn count');
      }
      stats.providerGenerations += response.codexTurns;
      for (const [index, result] of response.tracks.entries()) {
        const id = batch[index];
        if (result.reused) stats.reused += 1;
        if (producer && ['PENDING', 'PREPARED', 'HANDOFF_PENDING'].includes(result.writerStatus ?? '')) {
          stats.pendingMaterialization = (stats.pendingMaterialization ?? 0) + 1;
          logEvent('info', `Luna decision persisted for ${id}; Maestro materialization pending`);
        } else if (producer && ['STALE', 'ROLLED_BACK'].includes(result.writerStatus ?? '')) {
          stats.failures += 1;
          logEvent('warning', `Maestro did not materialize the Luna decision for ${id}: ${result.writerStatus}`);
        } else if (result.outcome === 'SEMANTIC_LABELS' || result.outcome === 'SEMANTIC_NONE' || result.outcome === 'UNRESOLVED_INSUFFICIENT_EVIDENCE') {
          const persisted = persistCanonicalSemanticResult(id, {
            outcome: result.outcome as CanonicalSemanticResult['outcome'],
            moods: result.moods,
          });
          if (persisted === 'labels') stats.labels += 1;
          else if (persisted === 'none') stats.none += 1;
          else stats.unresolved += 1;
        } else {
          stats.failures += 1;
          logEvent('warning', `Semantic mood tagging failed for ${id}: ${result.outcome}`);
        }
      }
    } catch (err: unknown) {
        stats.failures += batch.length;
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof MaestroRequestError && err.code === 'MAESTRO_UNAVAILABLE') {
          systemicTimeout = true;
          logEvent('error', `Maestro IPC is unavailable; stopping new semantic dispatch after ${batch[0]}`);
        }
        if (err instanceof LunaError && err.code === 'LUNA_USAGE_LIMIT') {
          usageLimitPaused = true;
          logEvent('warning', 'PAUSED_LUNA_USAGE_LIMIT_RESUME_SAFE: stopping new semantic dispatch');
        }
        if (err instanceof LunaError && err.code === 'LUNA_PROVIDER_BUDGET_EXHAUSTED') {
          budgetExhausted = true;
        }
        logEvent('warning', `Semantic mood batch failed for ${batch[0]}..${batch.at(-1)}: ${message}`);
    }
    stats.processed += batch.length;
    reportProgress({
      phase: 'semantic',
      label: 'Canonical semantic mood tagging',
      done: stats.processed,
      total: ids.length,
      errors: stats.failures || undefined,
      semantic: {
        labels: stats.labels,
        none: stats.none,
        unresolved: stats.unresolved,
        reused: stats.reused,
        providerGenerations: stats.providerGenerations,
        failures: stats.failures,
      },
    });
  }, options.signal, () => {
    if (systemicTimeout || usageLimitPaused || budgetExhausted) return true;
    if (options.legacyProviderCap === false) return false;
    if (!legacyProviderCapReached(options.providerCallBudget, stats.providerGenerations)) return false;
    if (!providerCapLogged) {
      providerCapLogged = true;
      logEvent('warning', `Semantic provider call cap reached (${SEMANTIC_PROVIDER_CALL_CAP}); stopping new dispatch`);
    }
    return true;
  }).finally(() => producer?.close());
  if (systemicTimeout) {
    throw new Error('SEMANTIC_RUNTIME_TIMEOUT: all dispatched operations settled; no new semantic work dispatched');
  }
  if (usageLimitPaused) {
    throw new Error('PAUSED_LUNA_USAGE_LIMIT_RESUME_SAFE');
  }
  return stats;
}
