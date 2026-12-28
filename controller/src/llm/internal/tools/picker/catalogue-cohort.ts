// Shared whole-cohort evidence reader. Not a queue-admission authority.
import * as library from '../../../../music/library.js';
import * as blocklist from '../../../../music/blocklist.js';
import { applyStrictLocks } from '../../../../music/show-filter.js';
import { applyTrackFloor } from '../../../../music/track-floor.js';
import { applyKnownTrackCeiling } from '../../../../music/track-duration.js';
import { withoutExplicit } from '../../../../music/explicit-policy.js';
import { intersectEpisodeSource } from '../../../../music/episode-source.js';
import { filterPickerCandidates } from '../../../../music/recency.js';
import type { PickerScope } from './scope.js';

export type CatalogueScope = Pick<PickerScope, 'recentIds'|'recentKeys'|'hardRecentIds'|'hardRecentKeys'|
  'genreLock'|'eraLock'|'moodLock'|'energyLock'|'vocalLock'|'minTrackSec'|'playlistLock'|'excludedIds'>
  & Partial<Pick<PickerScope, 'maxTrackSec'|'excludeExplicit'|'episodeSource'>>;
export function restrictPickerCatalogue(list: any[], scope: CatalogueScope) {
  const source = intersectEpisodeSource(list, scope.episodeSource ?? null);
  let pool = applyStrictLocks(withoutExplicit(source, scope.excludeExplicit ?? false), {
    genres: scope.genreLock, eras: scope.eraLock, moods: scope.moodLock, energies: scope.energyLock, vocals: scope.vocalLock,
  }, { starve: true });
  pool = applyKnownTrackCeiling(pool, scope.maxTrackSec ?? null);
  pool = applyTrackFloor(pool, scope.minTrackSec, { starve: true });
  if (scope.playlistLock) pool = pool.filter(s => s?.id && scope.playlistLock!.has(s.id));
  if (scope.excludedIds) pool = pool.filter(s => s?.id && !scope.excludedIds!.has(s.id));
  return pool;
}
export function filterEvidenceCohort(tracks: any[], scope: CatalogueScope, seenIds: ReadonlySet<string>, includeHard = true) {
  const restricted = restrictPickerCatalogue(tracks, scope);
  // Run the same cascade as the Picker, on the full observed mirror cohort.
  const common = { hardRecentIds: scope.hardRecentIds, hardRecentKeys: scope.hardRecentKeys,
    maxPerArtist: Infinity, cap: Infinity };
  const eligible = filterPickerCandidates(restricted, {...common, recentIds: scope.recentIds,
    recentKeys: scope.recentKeys, seenIds: new Set(seenIds)});
  // Tool-specific starvation may relax time recency even when the whole cohort
  // does not. Expose that ceiling independently, never as guaranteed admission.
  const hard = includeHard ? filterPickerCandidates(restricted, {...common, seenIds: new Set(seenIds)}) : [];
  return { eligible, hard };
}
export type EvidenceCohort = { status: 'complete'; eligible: any[]; hard: any[]; missing: number }
  | {status: 'incomplete'};
export async function readPickerEvidenceCohort(scope: CatalogueScope, seenIds: () => ReadonlySet<string>,
  deadlineMs: number, includeHard = true): Promise<EvidenceCohort> {
  if (performance.now() >= deadlineMs) return {status:'incomplete'};
  await library.load();
  if (performance.now() >= deadlineMs) return {status:'incomplete'};
  const ids = scope.playlistLock ? [...scope.playlistLock] : library.candidateFilterTracks().map(t=>t.id);
  const tracks: any[] = [];
  for (let offset=0; offset<ids.length; offset+=64) {
    if (performance.now() >= deadlineMs) return {status:'incomplete'};
    for(const id of ids.slice(offset,offset+64)) {
      const track=library.slimById(id); if(track)tracks.push(track);
    }
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  if (performance.now() >= deadlineMs) return {status:'incomplete'};
  const result=filterEvidenceCohort(blocklist.rejectBlocked(tracks),scope,seenIds(),includeHard);
  if (includeHard && performance.now() >= deadlineMs) return {status:'incomplete'};
  return {status:'complete',...result,missing:ids.length-tracks.length};
}
