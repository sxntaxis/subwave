// Shared generation decision for native SQLite readers. The absence of an
// activation table is the pre-cutover legacy default. Explicit rollback carries
// a fresh token. A broken marker is unavailable,
// never an excuse to expose the rollback index as the active acoustic model.
export const CLAP2_ID = 'clap2-medium:8e299e83c08a291711490105e82a345abadb5cdb:atlas-cpu-medium-5w-v1';
export function acousticGeneration(db) {
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='clap2_activation'").get()) {
      return { kind: 'legacy', table: 'track_audio_vectors', dimension: 512, token: 'legacy' };
    }
    const row = db.prepare(`SELECT a.generation_id,a.activation_token,g.generation_id AS matched_generation FROM clap2_activation a
      LEFT JOIN clap2_generation g ON g.singleton=1 AND a.generation_id=g.generation_id WHERE a.singleton=1`).get();
    if (row?.generation_id === 'legacy' && typeof row.activation_token === 'string' && row.activation_token.length > 0 && row.activation_token.length <= 128 && db.prepare("SELECT 1 FROM clap2_rollback_meta WHERE singleton=1 AND dim=512").get()) {
      return { kind: 'legacy', table: 'track_audio_vectors', dimension: 512, token: row.activation_token };
    }
    if (row?.generation_id === CLAP2_ID && row.matched_generation === CLAP2_ID && typeof row.activation_token === 'string' && row.activation_token.length > 0 && row.activation_token.length <= 128) {
      return { kind: 'clap2', table: 'clap2_identity_vectors', dimension: 640, token: row.activation_token };
    }
  } catch { /* corrupt or inaccessible generation */ }
  return { kind: 'unavailable', table: null, dimension: 0, token: null };
}
export function sameAcousticGeneration(a, b) {
  return a.kind === b.kind && a.token === b.token;
}
