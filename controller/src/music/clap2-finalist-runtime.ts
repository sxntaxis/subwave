import { Worker } from 'node:worker_threads';
import type { Clap2ActivationBinding } from './clap2-active-binding.js';
import { projectClap2Finalists, type FinalistSnapshot } from './clap2-finalist-evidence.js';
import { projectClap2CohortRanking, rankingCohortIds } from './clap2-cohort-ranking.js';
import { projectShowCaptionAffinity, type CaptionContext } from './clap2-show-caption.js';

export function readClap2Snapshot(binding: Clap2ActivationBinding, ids: string[], timeoutMs: number, mode: 'finalists' | 'continuity' = 'finalists'): Promise<FinalistSnapshot | null> {
  return new Promise(resolve => {
    let worker: Worker;
    try { worker = new Worker(new URL('./library-db/clap2-finalists-worker.mjs', import.meta.url), { execArgv: [] }); }
    catch { resolve(null); return; }
    let done = false;
    const finish = (result: FinalistSnapshot | null) => {
      if (done) return;
      done = true; clearTimeout(timer); void worker.terminate(); resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    worker.once('error', () => finish(null)); worker.once('exit', () => finish(null));
    worker.once('message', finish);
    try { worker.postMessage({ path: binding.path, generation: binding.generation, activationToken: binding.activationToken, ids, mode }); }
    catch { finish(null); }
  });
}

// Only an explicit integrated activation marker enables the runtime. Candidate
// import by itself remains inert. Read budget is shared across the whole page.
// Existing Essentia output and selection remain authoritative if unavailable.
export async function compareActiveClap2Finalists(candidateIds: readonly string[], predecessorId: string | undefined,
  binding: () => Clap2ActivationBinding | null,
  query: typeof readClap2Snapshot = readClap2Snapshot) {
  try {
    if (!candidateIds.length || candidateIds.length > 4 || new Set(candidateIds).size !== candidateIds.length ||
        candidateIds.some(id => !id || id.length > 256) || (predecessorId !== undefined && (!predecessorId || predecessorId.length > 256))) return null;
    const initial = binding(); if (!initial) return null;
    const ids = [...new Set([...candidateIds, ...(predecessorId ? [predecessorId] : [])])];
    const snapshot = await query(initial, ids, 750);
    const current = binding();
    if (!snapshot || current?.path !== initial.path || current.generation !== initial.generation || current.token !== initial.token) return null;
    return projectClap2Finalists(snapshot, candidateIds, predecessorId);
  } catch { return null; }
}

// One snapshot for the whole requested finalist set, including the page and
// verified recent context. Page boundaries must not change the comparison base.
// No expansion to unseen IDs, queue changes, or use of uncalibrated weights.
export async function compareActiveClap2FinalistCohort(candidateIds: readonly string[], pageIds: readonly string[],
  predecessorId: string | undefined, recentAiredIds: readonly string[], binding: () => Clap2ActivationBinding | null,
  query: typeof readClap2Snapshot = readClap2Snapshot, caption?: CaptionContext | null) {
  try {
    if (candidateIds.length > 12 || !pageIds.length || pageIds.length > 4 ||
        new Set(pageIds).size !== pageIds.length || pageIds.some(id => !candidateIds.includes(id))) return null;
    const recent = recentAiredIds.slice(0,5);
    const ids = rankingCohortIds(candidateIds,predecessorId,recent);
    if (!ids) return null;
    const initial = binding(); if (!initial) return null;
    const snapshot = await query(initial,ids,750);
    const current = binding();
    if (!snapshot || current?.path !== initial.path || current.generation !== initial.generation ||
        current.token !== initial.token || current.activationToken !== initial.activationToken) return null;
    const ranking = projectClap2CohortRanking(snapshot,candidateIds,predecessorId,recent);
    if (!ranking) return null;
    const rowsById = new Map(snapshot.rows.map(r => [r.id,r]));
    const detailIds = [...new Set([...pageIds,...(predecessorId ? [predecessorId] : [])])];
    const detail = projectClap2Finalists({...snapshot,rows:detailIds.map(id => rowsById.get(id)!)},pageIds,predecessorId);
    if (!detail) return null;
    let showCaption: ReturnType<typeof projectShowCaptionAffinity> = null;
    try { if (caption) showCaption=projectShowCaptionAffinity(snapshot,pageIds,caption); } catch { /* optional evidence */ }
    return {...detail, ...(showCaption ? {show_caption_affinity:showCaption} : {}), cohort_ranking:{...ranking, scope:'requested_discovered_finalists',
      candidates:ranking.candidates.filter(r => pageIds.includes(r.id))}};
  } catch { return null; }
}
