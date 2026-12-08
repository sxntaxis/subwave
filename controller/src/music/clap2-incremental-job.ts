// Orchestration seam shared by analysis CLI/tagger. A missing observation is
// not proof of deletion; a failed job never publishes a partial recording.
import type { OriginalSource, Clap2WriteTicket } from './clap2-generation-write.js';
import type { EncodedAudio } from './clap2-encoder-client.js';
import { sameObservation, type SourceObservation } from './clap2-original-source.js';

interface StagedOriginal { path: string; expectedBytes: number; complete: true; cleanup(): Promise<void> }
export interface IncrementalDependencies {
  observe(id: string): Promise<SourceObservation | null>;
  begin(id: string, source: OriginalSource): Clap2WriteTicket | null;
  invalidate(ticket: Clap2WriteTicket, observed: OriginalSource): boolean;
  stage(observation: SourceObservation): Promise<StagedOriginal>;
  encode(id: string, staged: StagedOriginal): Promise<{ ok: true; value: EncodedAudio } | { ok: false; reason: string }>;
  commit(ticket: Clap2WriteTicket, audio: EncodedAudio, observed: OriginalSource): boolean;
}
export type IncrementalOutcome = 'stored' | 'source-unavailable' | 'not-admitted' | 'source-changed' | 'encode-deferred' | 'not-committed' | 'failed';
export async function runClap2Job(id: string, deps: IncrementalDependencies): Promise<IncrementalOutcome> {
  let staged: StagedOriginal | undefined;
  try {
    const before = await deps.observe(id);
    if (!before) return 'source-unavailable';
    const ticket = deps.begin(id, before.source);
    if (!ticket) return 'not-admitted';
    try { staged = await deps.stage(before); }
    catch {
      const observed = await deps.observe(id);
      if (observed && !sameObservation(before, observed)) {
        deps.invalidate(ticket, observed.source);
        return 'source-changed';
      }
      return 'failed';
    }
    const transferred = await deps.observe(id);
    if (!transferred) return 'source-unavailable';
    if (!sameObservation(before, transferred)) {
      deps.invalidate(ticket, transferred.source);
      return 'source-changed';
    }
    const result = await deps.encode(id, staged);
    const after = await deps.observe(id);
    if (!after) return 'source-unavailable';
    if (!sameObservation(before, after)) {
      deps.invalidate(ticket, after.source);
      return 'source-changed';
    }
    if (!result.ok) return 'encode-deferred';
    return deps.commit(ticket, result.value, after.source) ? 'stored' : 'not-committed';
  } catch { return 'failed'; }
  finally { if (staged) await staged.cleanup().catch(() => {}); }
}
