// Sonic journeys: waypoint vectors interpolated through the CLAP audio space from
// the current track to a destination vibe. dj-agent advances one waypoint per pick
// and uses it as the audio-KNN anchor. Degrades to null when the audio index is
// empty. Audio vectors are stored L2-normalised, so slerp stays on the manifold.

import * as db from './library-db.js';
import { acousticGeneration } from './library-db/acoustic-generation.mjs';
import { journeyBinding, buildBoundWaypoints, normalize, type JourneyBinding, type JourneyWaypoint } from './journey-binding.js';

export { slerp, interpolate } from './journey-binding.js';

export function currentJourneyBinding(): JourneyBinding | null {
  const handle = db.getDb();
  return handle ? journeyBinding(acousticGeneration(handle), db.getDbNonce()) : null;
}

// Mean of the audio vectors for a set of track ids, renormalised. null when
// none carry a vector; ids without one are skipped.
export function audioCentroid(ids: string[]): number[] | null {
  const binding = currentJourneyBinding();
  if (!binding) return null;
  let acc: number[] | null = null;
  let count = 0;
  for (const id of ids) {
    const v = db.getAudioVector(id);
    if (!v) continue;
    if (v.length !== binding.dimension || !v.every(Number.isFinite)) return null;
    if (!acc) acc = new Array(v.length).fill(0);
    for (let i = 0; i < v.length; i++) acc[i] += v[i];
    count++;
  }
  if (!acc || count === 0) return null;
  for (let i = 0; i < acc.length; i++) acc[i] /= count;
  return normalize(acc);
}

export interface JourneyOpts {
  startId: string;
  // Destination: a specific track's vector (endId) OR the centroid of a bucket
  // of ids (endIds, e.g. an energy/mood bucket). endId wins when both are set.
  endId?: string | null;
  endIds?: string[] | null;
  steps: number; // how many picks the journey spans (clamped 1..8)
}

export interface Journey {
  waypoints: JourneyWaypoint[]; // one per step; final waypoint ≈ destination
  steps: number;
}

// Returns null (fall back to today's behaviour) when the start track has no
// audio vector, the destination can't be resolved, or the two are the same point.
export function buildJourney(opts: JourneyOpts): Journey | null {
  const handle = db.getDb();
  if (!handle) return null;
  return handle.transaction(() => buildBoundJourney(opts))();
}

function buildBoundJourney(opts: JourneyOpts): Journey | null {
  const binding = currentJourneyBinding();
  if (!binding || !Number.isFinite(opts.steps)) return null;
  const startVec = db.getAudioVector(opts.startId);
  if (!startVec) return null;
  const start = Array.from(startVec);

  let end: number[] | null = null;
  if (opts.endId) {
    const v = db.getAudioVector(opts.endId);
    end = v ? Array.from(v) : null;
  } else if (opts.endIds && opts.endIds.length) {
    end = audioCentroid(opts.endIds);
  }
  if (!end) return null;
  const waypoints = buildBoundWaypoints(binding, start, end, opts.steps);
  return waypoints ? { waypoints, steps: waypoints.length } : null;
}
