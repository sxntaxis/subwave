// Sparse, descriptive evidence for already-admitted finalists. No ranking,
// probabilities, genre labels, energy inference, or new selection authority.
import { CLAP2_GENERATION, assertClap2Header, decodeStoredClap2Evidence,
  type StagedAcousticEvidence, type StoredRecording, type StoredWindow } from './clap2-generation-store.js';
import { endpointCosine, identityCosine, type TemporalRecording } from './clap2-temporal.js';

export interface FinalistSnapshot {
  generation: string;
  header: Parameters<typeof assertClap2Header>[0];
  rows: { id: string; recording?: StoredRecording; windows: StoredWindow[] }[];
}

export function sampledClap2Development(recording: TemporalRecording) {
  const windows = recording.windows;
  // Descriptive change between nonoverlapping samples only. Five snapshots
  // cannot identify an exact section boundary, a climax, or a continuous curve.
  const changes: { from: string; to: string; cosine: number }[] = [];
  for (let i = 0; i < windows.length; i++) {
    for (let j = i + 1; j < windows.length; j++) {
      if (windows[i].endFrame > windows[j].startFrame) continue;
      const cosine = identityCosine({ generation: recording.generation, values: windows[i].vector },
        { generation: recording.generation, values: windows[j].vector }, CLAP2_GENERATION);
      if (cosine !== null) changes.push({ from: windows[i].role, to: windows[j].role, cosine });
    }
  }
  let end = 0, sampledFrames = 0;
  for (const w of windows) {
    sampledFrames += Math.max(0, w.endFrame - Math.max(end, w.startFrame));
    end = Math.max(end, w.endFrame);
  }
  return {
    source_frames: recording.sourceFrames,
    sample_rate_hz: recording.sampleRateHz,
    sampled_frames: sampledFrames,
    distinct_intervals: new Set(windows.map(w => `${w.startFrame}:${w.endFrame}`)).size,
    windows: windows.map(w => ({ role: w.role, start_frame: w.startFrame, end_frame: w.endFrame,
      rms_linear: w.rmsLinear })),
    nonoverlapping_pair_cosines: changes,
  };
}

// The exact requested row order is part of the private transport contract.
// No raw embeddings, source fingerprints or private paths escape this projection.
export function projectClap2Finalists(snapshot: FinalistSnapshot, candidateIds: readonly string[], predecessorId?: string) {
  if (!candidateIds.length || candidateIds.length > 4 || new Set(candidateIds).size !== candidateIds.length ||
      candidateIds.some(id => !id || id.length > 256) || snapshot.generation !== CLAP2_GENERATION) return null;
  const requested = [...new Set([...candidateIds, ...(predecessorId ? [predecessorId] : [])])];
  if (!Array.isArray(snapshot.rows) || snapshot.rows.length !== requested.length ||
      snapshot.rows.some((r, i) => r.id !== requested[i] || !Array.isArray(r.windows) || r.windows.length > 5)) return null;
  assertClap2Header(snapshot.header);
  const evidence = new Map<string, StagedAcousticEvidence>();
  for (const r of snapshot.rows) evidence.set(r.id, decodeStoredClap2Evidence(r.id, r.recording, r.windows));
  const outgoing = predecessorId ? evidence.get(predecessorId) : undefined;
  const candidates = candidateIds.map(id => {
    const r = evidence.get(id)!;
    if (r.status !== 'available') return { id, status: r.status };
    return { id, status: r.status, sampled_development: sampledClap2Development(r.temporal),
      // A track cannot meaningfully transition to itself for this purpose.
      predecessor_identity_cosine: outgoing?.status === 'available' && id !== predecessorId
        ? identityCosine(outgoing.identity, r.identity, CLAP2_GENERATION) : null,
      predecessor_finish_to_start_cosine: outgoing?.status === 'available' && id !== predecessorId
        ? endpointCosine(outgoing.temporal, r.temporal, CLAP2_GENERATION) : null };
  });
  return { generation: CLAP2_GENERATION, predecessor_id: predecessorId ?? null,
    predecessor_status: outgoing?.status ?? 'unknown',
    note: 'Sparse sampled audio; raw cosine is acoustic similarity, not transition quality, energy or probability. RMS is not perceptual loudness. Missing evidence is unknown.', candidates };
}
