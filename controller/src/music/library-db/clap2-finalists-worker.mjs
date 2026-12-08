// Private, one-shot native SQLite reader. One read transaction covers both
// the activation marker and all requested recording rows. No vector search,
// no media paths, no live writes, no full-catalogue load.
import { parentPort } from 'node:worker_threads';
import Database from 'better-sqlite3';
const generation = 'clap2-medium:8e299e83c08a291711490105e82a345abadb5cdb:atlas-cpu-medium-5w-v1';
parentPort.once('message', job => {
  let db;
  try {
    if (job?.generation !== generation || !Array.isArray(job.ids) || !job.ids.length || job.ids.length > (job.mode === 'continuity' ? 4097 : 24) ||
        new Set(job.ids).size !== job.ids.length || job.ids.some(id => typeof id !== 'string' || !id || id.length > 256)) throw new Error('invalid cohort');
    db = new Database(job.path, { readonly: true, fileMustExist: true, timeout: 250 });
    const result = db.transaction(() => {
      const h = db.prepare(`SELECT a.activation_token, g.generation_id, g.manifest_json, g.provenance_json
        FROM clap2_activation a JOIN clap2_generation g ON g.singleton=1 AND g.generation_id=a.generation_id WHERE a.singleton=1`).get();
      if (h?.generation_id !== generation || h.activation_token !== job.activationToken) throw new Error('generation unavailable');
      const r = db.prepare('SELECT * FROM clap2_recordings WHERE id=? AND EXISTS(SELECT 1 FROM tracks WHERE tracks.id=clap2_recordings.id)');
      const w = db.prepare('SELECT * FROM clap2_windows WHERE id=? ORDER BY ordinal LIMIT 6');
      return { generation, header: h, rows: job.ids.map(id => {
        const recording = r.get(id);
        return { id, recording, windows: recording ? w.all(id) : [] };
      }) };
    })();
    parentPort.postMessage(result);
  } catch { parentPort.postMessage(null); }
  finally { db?.close(); }
});
