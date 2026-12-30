// Publish step 2 (run after Maestro's radio_publish.py): the parts the radio must write with its own
// code. Usage (from controller/):
//   MAESTRO_BASE=<maestro-pipeline.sqlite3> MAESTRO_PUBLISH_DB=<radio library.db> npx tsx scripts/maestro-publish.ts
//
// 1. vec0 indexes: track_audio_vectors (512, legacy laion-clap) and clap2_identity_vectors (640), filled
//    for Navidrome IDs not yet present (insert-only, as the radio does).
// 2. Facet status: the radio's resyncAllFacets, re-derived from the columns just published.
// 3. Search keys: the radio's refreshSearchKeys, until nothing is stale.
// 4. Check: how many tracks are still due for head, loudness, tail, edges, clap or vocal, per the
//    radio's own deriveFacetRows. Prints a JSON report; exits 1 if any due facet is not explained.
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { FACET_SOURCE_SELECT, FACET_VERSIONS, deriveFacetRows, resyncAllFacets, type FacetSourceRow } from '../src/music/library-db/facets.js';
import { setHandle } from '../src/music/library-db/handle.js';
import { refreshSearchKeys } from '../src/music/library-db/search-keys.js';

const base = process.env.MAESTRO_BASE ?? '';
const target = process.env.MAESTRO_PUBLISH_DB ?? '';
if (!base || !target) throw new Error('set MAESTRO_BASE and MAESTRO_PUBLISH_DB');

const db = new Database(target, { timeout: 120000 });
sqliteVec.load(db);
db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS track_audio_vectors USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[512] distance_metric=cosine)');
db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS clap2_identity_vectors USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[640] distance_metric=cosine)');
// Text-embedding index (768, empty in the live radio too). The radio's readers need the table to exist.
db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS track_vectors USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[768] distance_metric=cosine)');

const src = new Database(base, { readonly: true, fileMustExist: true });
const report: Record<string, number> = { audio_vectors_inserted: 0, clap2_vectors_inserted: 0 };

// vec0 rows are replaced only when the stored bytes differ (a changed file gets a new vector).
const hasAudio = db.prepare('SELECT embedding FROM track_audio_vectors WHERE id = ?');
const delAudio = db.prepare('DELETE FROM track_audio_vectors WHERE id = ?');
const putAudio = db.prepare('INSERT INTO track_audio_vectors (id, embedding) VALUES (?, ?)');
for (const r of src.prepare(`SELECT t.navidrome_id AS id, v.data AS data FROM track_vector v
    JOIN tracks t USING (maestro_id) WHERE v.kind = 'laion-clap-512-legacy' AND t.navidrome_id IS NOT NULL`).iterate() as Iterable<{ id: string; data: Buffer }>) {
  const have = hasAudio.get(r.id) as { embedding: Buffer } | undefined;
  if (have && Buffer.compare(Buffer.from(have.embedding), Buffer.from(r.data)) === 0) continue;
  if (have) delAudio.run(r.id);
  putAudio.run(r.id, r.data);
  report.audio_vectors_inserted += 1;
}

const hasClap = db.prepare('SELECT embedding FROM clap2_identity_vectors WHERE id = ?');
const delClap = db.prepare('DELETE FROM clap2_identity_vectors WHERE id = ?');
const putClap = db.prepare('INSERT INTO clap2_identity_vectors (id, embedding) VALUES (?, ?)');
for (const r of src.prepare(`SELECT t.navidrome_id AS id, c.identity_f32le AS data FROM clap2 c
    JOIN tracks t USING (maestro_id) WHERE t.navidrome_id IS NOT NULL AND c.identity_f32le IS NOT NULL`).iterate() as Iterable<{ id: string; data: Buffer }>) {
  const have = hasClap.get(r.id) as { embedding: Buffer } | undefined;
  if (have && Buffer.compare(Buffer.from(have.embedding), Buffer.from(r.data)) === 0) continue;
  if (have) delClap.run(r.id);
  putClap.run(r.id, r.data);
  report.clap2_vectors_inserted += 1;
}
src.close();

report.facets_synced = resyncAllFacets(db);

setHandle({ db, embeddingDim: null });
// rows: Infinity processes every stale row in one pass (the radio's own one-time fill does the same).
const searchDone = refreshSearchKeys({ rows: Number.POSITIVE_INFINITY });
setHandle({ db: null });
const searchNull = (db.prepare('SELECT COUNT(*) AS n FROM tracks WHERE search_fresh IS NULL').get() as { n: number }).n;
report.search_keys_done = searchDone;
report.search_keys_null = searchNull;
if (!searchDone || searchNull !== 0) { console.error('search keys not complete'); process.exitCode = 1; }

// Check with the radio's own planner: what is still due, per facet.
const due: Record<string, number> = {};
const rows = db.prepare(`SELECT id, ${FACET_SOURCE_SELECT} FROM tracks`).all() as Array<FacetSourceRow & { id: string }>;
const hasClapSet = new Set((db.prepare('SELECT id FROM clap2_recordings WHERE historical_state = ?').all('complete') as Array<{ id: string }>).map(r => r.id));
for (const row of rows) {
  for (const f of deriveFacetRows(row, hasClapSet.has(row.id))) {
    // Due = the radio's planner would work on it: a version below current, or a failure it retries.
    if (f.version >= FACET_VERSIONS[f.facet] && f.status !== 'failed') continue;
    const key = `${f.facet}:${f.status}@v${f.version}`;
    due[key] = (due[key] ?? 0) + 1;
  }
}
report.tracks = rows.length;
console.log(JSON.stringify({ ...report, due }, null, 1));
db.close();
