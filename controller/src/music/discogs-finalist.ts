import { readDiscogs400 } from '../coyote/client.js';
import { compare, describe, validate, type Profile } from './discogs-context.js';
import { configuredMaestroSocket, readMaestroDiscogs400, usesMaestroSemanticBackend } from './semantic/maestro-handoff.js';

type Row = { status: string; generation?: string; nav?: unknown[]; receipt?: string;
  bounds?: Profile['bounds']; scores?: Profile['scores'] };
type Response = { generation: string; classes: string[]; tracks: Record<string, Row> };

export async function discogsFinalistContext(ids: string[], predecessorId?: string | null) {
  const unique = [...new Set([...ids, ...(predecessorId ? [predecessorId] : [])])];
  if (!ids.length || ids.length > 4 || unique.length > 5) return null;
  const raw = await (usesMaestroSemanticBackend()
    ? readMaestroDiscogs400(configuredMaestroSocket(), unique, 1500)
    : readDiscogs400(unique, 1500)) as Response;
  if (!raw || !Array.isArray(raw.classes) || !raw.tracks ||
      Object.keys(raw.tracks).length !== unique.length || unique.some(id => !Object.hasOwn(raw.tracks,id))) return null;
  const profiles = new Map<string, Profile>();
  for (const id of unique) {
    const row = raw.tracks[id];
    if (row.status !== 'COMPLETE') continue;
    if (row.generation !== raw.generation || row.nav?.[0] !== id ||
        !row.receipt || !/^[a-f0-9]{64}$/.test(row.receipt) || !row.bounds || !row.scores) return null;
    const profile = { generation: raw.generation, classes: raw.classes, bounds: row.bounds, scores: row.scores };
    validate(profile);
    profiles.set(id, profile);
  }
  const prior = predecessorId ? profiles.get(predecessorId) : undefined;
  const candidates = ids.flatMap(id => {
    const profile = profiles.get(id);
    if (!profile) return [];
    return [{ id, ...describe(profile, 5), ...(prior ? { predecessor_comparison: compare(prior,profile) } : {}) }];
  });
  return candidates.length ? { predecessorId: prior ? predecessorId : null, candidates } : null;
}
