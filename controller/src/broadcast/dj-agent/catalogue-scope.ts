// Shared autonomous discovery scope. Read-only; no queue admission or model call.
import * as settings from '../../settings.js';
import * as library from '../../music/library.js';
import * as subsonic from '../../music/subsonic.js';
import { resolveShowPlaylistPoolDetailed, resolveExcludedPlaylistIdsDetailed } from '../../music/show-playlist.js';
import { recencyWindowsForLibrary } from '../../music/recency.js';
import { showNoRepeatGuard } from '../../music/show-recency.js';
import { hasEraBound, genreResolutionWarningOnce, type VocalMode } from '../../music/show-filter.js';

export interface CatalogueRecencySource {
  recentlyPlayed(hours: number): { ids: Set<string>; keys: Set<string> };
  queuedIds(): Set<string>;
  recentlyPlayedByCount(n: number): { ids: Set<string>; keys: Set<string> };
}
export async function resolveAutonomousCatalogueScope(queue: CatalogueRecencySource,
  resolveShow: () => ReturnType<typeof settings.resolveActiveShow>,
  onShow?: (id: string | undefined) => void, log?: (kind: string, message: string) => void) {
  await library.load();
  const stats = library.stats();
  // Sized off the MIRROR, not `stats.total` (TAGGED tracks only) — see the same
  // note in music/picker.ts. Both paths must agree on how big the library is.
  const librarySize = stats.mirrorTotal || stats.total;
  const windows = recencyWindowsForLibrary(stats.distinctArtists, librarySize);
  // Track-recency window scales to the library's artist diversity. Artist
  // recency is deliberately NOT applied at the agent-tool layer (#618).
  const { ids: recentIds, keys: recentKeys } = queue.recentlyPlayed(windows.trackHours);
  // Queued-but-unaired ids belong in the RELAXABLE set — in-flight, not
  // recently played, so they must not tighten the hard guard.
  for (const id of queue.queuedIds()) recentIds.add(id);

  // Show playlist anchor, resolved at the pick's look-ahead moment (showAt) so
  // the anchor is the show that will be on air — the same clock as pickSystem's
  // brief and buildTools' locks. Strict → a hard lock intersecting every tool's
  // results; soft → tracks exposed via showPlaylistTracks, no lock.
  const activeShow = resolveShow();
  onShow?.(activeShow?.id);
  const anchorResult = activeShow ? await resolveShowPlaylistPoolDetailed(activeShow) : null;
  const playlistPool=anchorResult?.pool ?? null;
  const playlistLock = playlistPool && activeShow?.playlistStrict ? playlistPool.ids : null;
  const playlistTracks = playlistPool?.tracks ?? null;
  const exclusionResult=activeShow ? await resolveExcludedPlaylistIdsDetailed(activeShow) : null;
  const excludedIds=exclusionResult?.ids ?? null;

  // Strict music locks for the discovery tools (filtersStrict), resolved here
  // once off the same show snapshot as the playlist pool — async work the sync
  // buildTools can't do — so prompt-brief and tool-locks agree across a
  // boundary. Each lock is an any-of list (#929); locks AND across attributes.
  const strict = !!activeShow?.filtersStrict;
  // Genre free text → the library's exact tags, dropping any that don't resolve
  // (no genre lock rather than a starved-to-empty tool). Mirrors the pool path.
  let genreLock: string[] | null = null;
  if (strict && activeShow?.genres?.length) {
    const resolved: string[] = [];
    for (const g of activeShow.genres) {
      try {
        const r = await subsonic.resolveGenreName(g);
        const warning = log ? genreResolutionWarningOnce(g, r) : null;
        if (warning) log?.('picker', `Show "${activeShow?.name ?? 'auto'}": ${warning}`);
        if (r) resolved.push(r);
      } catch {}
    }
    genreLock = resolved.length ? resolved : null;
  }
  const eraLock = strict && hasEraBound(activeShow?.eras) ? activeShow!.eras : null;
  // Mood / energy locks only bite when the tagger / analyzer has run: on an
  // untagged library a hard lock empties every tool for the whole show and
  // trips the breaker with a misleading "model can't handle tools" diagnosis.
  const hasMoodCoverage = Object.keys(stats.byMood ?? {}).length > 0;
  const hasEnergyCoverage = Object.keys(stats.byEnergy ?? {}).length > 0;
  const moodLock = strict && activeShow?.moods?.length && hasMoodCoverage ? activeShow.moods : null;
  const energyLock = strict && activeShow?.energies?.length && hasEnergyCoverage ? activeShow.energies : null;
  // Same coverage gate: vocal ranges come from the OPT-IN heavy analyzer, so
  // "nothing measured" is the norm. Counted lazily, so only a show that pins
  // vocal steering pays for the query.
  const vocalLock = strict && activeShow?.vocals && library.vocalAnalyzedCount() > 0
    ? (activeShow.vocals as VocalMode)
    : null;

  // The show's own minimum track length (#1573), resolved before the no-repeat
  // guard because that guard counts the rotation this floor has thinned.
  const minTrackSec = settings.effectiveMinTrackSec(activeShow);

  // Count-based HARD no-repeat guard: the last N distinct plays can't re-air,
  // and unlike recentIds/recentKeys this survives the tool-level starvation
  // cascade. A resolved strict playlist is its own catalogue, so clamp to its
  // real identity count; 0 leaves the relaxable window in charge.
  const effN = showNoRepeatGuard(
    settings.get().llm?.noRepeatWindow ?? 0,
    librarySize,
    {
      show: activeShow,
      playlistTracks,
      excludedIds,
      resolvedGenres: genreLock ?? [],
      minTrackSec,
      playlistGenreAuthoritative: !!activeShow?.playlistStrict && !!playlistPool?.tracks?.length,
    },
  ).window;
  const { ids: hardRecentIds, keys: hardRecentKeys } = queue.recentlyPlayedByCount(effN);
  const sourceComplete=(!anchorResult || anchorResult.resolved===anchorResult.requested)
    && (!exclusionResult || exclusionResult.resolved===exclusionResult.requested)
    && !(activeShow?.playlistStrict && activeShow.playlistIds?.length && !playlistPool);
  return { activeShow, playlistPool, sourceComplete, trackRecencyHours:windows.trackHours, hardNoRepeatWindow:effN, recentIds, recentKeys, hardRecentIds, hardRecentKeys, genreLock, eraLock, moodLock, energyLock, vocalLock, minTrackSec, playlistLock, playlistTracks, excludedIds };
}
