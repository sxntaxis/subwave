import { acousticGeneration } from './acoustic-generation.mjs';
// Single aggregate definition for maintenance and the read-only stats worker.
// The mirror count and the tagged totals are two reads, not one pass: a single
// pass has to visit every wide row, while apart the mirror count reads any small
// index and the tagged half reads idx_tracks_stats alone (#1937). Empty moods,
// blank artists and untagged timestamps keep their original exclusions.
export function computeLibraryStats(d, hasMoods) {
  const { mirrorTotal } = d.prepare('SELECT COUNT(*) AS mirrorTotal FROM tracks').get();
  const tagged = d.prepare(`
    SELECT COUNT(*) AS total,
           COUNT(DISTINCT LOWER(TRIM(artist))) FILTER (
             WHERE artist IS NOT NULL AND TRIM(artist) != ''
           ) AS distinctArtists,
           MAX(tagged_at) AS updatedAt
      FROM tracks WHERE ${hasMoods}
  `).get();
  const byMood = {};
  for (const r of d.prepare(`SELECT value AS mood, COUNT(*) AS n FROM tracks, json_each(tracks.moods)
    WHERE ${hasMoods} GROUP BY value`).all()) byMood[r.mood] = r.n;
  const byEnergy = {};
  const bySource = {};
  for (const r of d.prepare(`SELECT energy, source, COUNT(*) AS n FROM tracks
    WHERE ${hasMoods} GROUP BY energy, source`).all()) {
    if (r.energy !== null) byEnergy[r.energy] = (byEnergy[r.energy] ?? 0) + r.n;
    if (r.source !== null) {
      const previous = Object.hasOwn(bySource, r.source) ? bySource[r.source] : 0;
      bySource[r.source] = (previous ?? 0) + r.n;
    }
  }
  // Per-tag counts, not a partition: a track counts toward every genre it
  // carries, so the sum can exceed `total`.
  const byGenre = {};
  for (const r of d.prepare(`SELECT value AS genre, COUNT(*) AS n FROM tracks, json_each(tracks.genres)
    WHERE ${hasMoods} AND tracks.genres IS NOT NULL GROUP BY value`).all()) byGenre[r.genre] = r.n;
  const withEmbedding = d.prepare('SELECT COUNT(*) AS n FROM track_vectors').get().n;
  const { table } = acousticGeneration(d);
  const withAudioEmbedding = table ? d.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n : 0;
  return {
    ...tagged, mirrorTotal, updatedAt: tagged.updatedAt || null,
    byMood, byEnergy, byGenre, bySource, withEmbedding, withAudioEmbedding,
  };
}
