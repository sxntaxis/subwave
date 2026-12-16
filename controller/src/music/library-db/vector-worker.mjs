// Native SQLite searches run here, never on Express's event loop. Each job gets
// a fresh read-only connection so a library restore cannot leave a cached inode.
import { parentPort } from 'node:worker_threads';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { queryKnn } from './knn-query.mjs';
import { acousticGeneration, sameAcousticGeneration } from './acoustic-generation.mjs';

parentPort.on('message', job => {
  let database;
  try {
    database = new Database(job.path, { readonly: true, fileMustExist: true });
    sqliteVec.load(database);
    if (job.table === 'clap2_identity_vectors') {
      const generation = 'clap2-medium:8e299e83c08a291711490105e82a345abadb5cdb:atlas-cpu-medium-5w-v1';
      // A single read transaction binds the header and actual KNN query.
      const hits = database.transaction(() => {
        const active = acousticGeneration(database);
        if (job.generation !== generation || active.kind !== 'clap2' || active.token !== job.activationToken || job.seed !== null ||
            !Array.isArray(job.vector) || job.vector.length !== 640 || job.vector.some(x => !Number.isFinite(x))) throw new Error('Incompatible CLAP2 search');
        const v = new Float32Array(job.vector);
        let norm = 0; for (const x of v) norm += x*x;
        if (Math.abs(Math.sqrt(norm)-1) > 1e-5 || !Number.isSafeInteger(job.k) || job.k < 1 || job.k > 262) throw new Error('Invalid CLAP2 query');
        return queryKnn(database, Buffer.from(v.buffer), job.k, null, job.table, new Set(job.excludeIds));
      })();
      parentPort.postMessage({ id: job.id, generation, hits });
      return;
    }
    if (job.table !== 'track_vectors' && job.table !== 'track_audio_vectors') throw new Error('Unknown vector table');
    const hits = database.transaction(() => {
      let table = job.table;
      if (table === 'track_audio_vectors') {
        const current = acousticGeneration(database);
        // Legacy callers without an explicit selector can only read legacy.
        if (!current.table || (job.acoustic ? !sameAcousticGeneration(job.acoustic, current) : current.kind !== 'legacy') ||
            (current.kind !== 'legacy' && job.seed == null)) return [];
        table = current.table;
      }
      const buffer = job.seed != null
        ? database.prepare(`SELECT embedding FROM ${table} WHERE id = ?`).get(job.seed)?.embedding
        : Buffer.from(new Float32Array(job.vector).buffer);
      return buffer ? queryKnn(database, buffer, job.k, job.seed, table, new Set(job.excludeIds)) : [];
    })();
    parentPort.postMessage({ id: job.id, hits });
  } catch (error) {
    parentPort.postMessage({ id: job.id, error: error.message });
  } finally {
    database?.close();
  }
});
