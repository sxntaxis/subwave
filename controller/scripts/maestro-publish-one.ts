// One-track counterpart to maestro-publish.ts. Never re-derives the library.
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { pathToFileURL } from 'node:url';
import { syncTrackFacets } from '../src/music/library-db/facets.js';
import { setHandle } from '../src/music/library-db/handle.js';
import { refreshSearchKeyForTrack } from '../src/music/library-db/search-keys.js';

export function publishOne(base: string, target: string, id: string): void {
  if (!base || !target || !id) throw new Error('base, target and Navidrome id are required');
  const source = new Database(base, { readonly: true, fileMustExist: true });
  const db = new Database(target, { fileMustExist: true, timeout: 120000 });
  try {
    sqliteVec.load(db);
    const track = source.prepare('SELECT maestro_id FROM tracks WHERE navidrome_id=?').get(id) as
      | { maestro_id: string } | undefined;
    if (!track) throw new Error('Maestro track is missing');
    const audio = source.prepare(
      "SELECT data FROM track_vector WHERE maestro_id=? AND kind='laion-clap-512-legacy'",
    ).get(track.maestro_id) as { data: Buffer } | undefined;
    const clap = source.prepare('SELECT identity_f32le AS data FROM clap2 WHERE maestro_id=?')
      .get(track.maestro_id) as { data: Buffer | null } | undefined;
    setHandle({ db, embeddingDim: null });
    db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM tracks WHERE id=?').get(id)) throw new Error('radio track is missing');
      for (const [table, value] of [
        ['track_audio_vectors', audio?.data],
        ['clap2_identity_vectors', clap?.data],
      ] as const) {
        if (!value) continue; // Missing source is not permission to erase a radio vector.
        const have = db.prepare(`SELECT embedding FROM ${table} WHERE id=?`).get(id) as
          | { embedding: Buffer } | undefined;
        if (have && Buffer.compare(Buffer.from(have.embedding), Buffer.from(value)) === 0) continue;
        if (have) db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
        db.prepare(`INSERT INTO ${table}(id,embedding) VALUES(?,?)`).run(id, value);
      }
      syncTrackFacets(id, { rederive: true });
      if (!refreshSearchKeyForTrack(db, id)) throw new Error('radio search key could not be refreshed');
    }).immediate();
  } finally {
    setHandle({ db: null });
    source.close();
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  publishOne(process.env.MAESTRO_BASE ?? '', process.env.MAESTRO_PUBLISH_DB ?? '', process.argv[2] ?? '');
}
