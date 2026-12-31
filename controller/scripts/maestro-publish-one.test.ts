import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { createTempDir, removeTempDir } from './test-utils/temp-dir.js';

const state = createTempDir(join(tmpdir(), 'maestro-one-'));
process.env.STATE_DIR = state;
const library = await import('../src/music/library-db.js');
const { publishOne } = await import('./maestro-publish-one.js');
const base = join(state, 'maestro.sqlite');
const radio = join(state, 'library.db');
await library.open({ embeddingDim: 8 });
library.upsertTrackMeta('wanted', { title: 'Café Target', artist: 'Some Artist', album: 'Album', genres: ['Jazz'], year: 2020 });
library.upsertTrackMeta('other', { title: 'Untouched', artist: 'Other', album: 'Album', genres: ['Rock'], year: 2020 });
library.close();
const source = new Database(base);
source.exec(`
  CREATE TABLE tracks(maestro_id TEXT PRIMARY KEY, navidrome_id TEXT UNIQUE);
  CREATE TABLE track_vector(maestro_id TEXT, kind TEXT, data BLOB);
  CREATE TABLE clap2(maestro_id TEXT, identity_f32le BLOB);
  INSERT INTO tracks VALUES ('m1','wanted'),('m2','other');
`);
const vector = Buffer.from(new Float32Array(640).fill(0.125).buffer);
source.prepare('INSERT INTO clap2 VALUES (?,?)').run('m1', vector);
source.close();

test('targeted publish updates only the requested track, idempotently', () => {
  const before = new Database(radio);
  sqliteVec.load(before);
  before.exec('CREATE VIRTUAL TABLE IF NOT EXISTS clap2_identity_vectors USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[640] distance_metric=cosine)');
  before.prepare('UPDATE tracks SET search_fresh=NULL WHERE id IN (?,?)').run('wanted', 'other');
  const otherFacets = before.prepare('SELECT * FROM track_facet_status WHERE track_id=? ORDER BY facet').all('other');
  before.close();
  publishOne(base, radio, 'wanted');
  publishOne(base, radio, 'wanted');
  const result = new Database(radio);
  sqliteVec.load(result);
  assert.deepEqual(result.prepare('SELECT title_key,search_fresh FROM tracks WHERE id=?').get('wanted'),
    { title_key: 'café target', search_fresh: 1 });
  assert.deepEqual(result.prepare('SELECT search_fresh FROM tracks WHERE id=?').get('other'), { search_fresh: null });
  assert.equal((result.prepare('SELECT COUNT(*) AS n FROM clap2_identity_vectors WHERE id=?').get('wanted') as { n: number }).n, 1);
  assert.equal((result.prepare('SELECT COUNT(*) AS n FROM clap2_identity_vectors WHERE id=?').get('other') as { n: number }).n, 0);
  assert.deepEqual(result.prepare('SELECT * FROM track_facet_status WHERE track_id=? ORDER BY facet').all('other'),
    otherFacets, 'other track facets are not re-derived');
  result.close();
});

test('missing Maestro ID fails closed', () => {
  assert.throws(() => publishOne(base, radio, 'not-found'), /Maestro track is missing/);
});

test('invalid vector rolls back and does not refresh the track search key', () => {
  const src = new Database(base);
  src.prepare('INSERT INTO clap2 VALUES (?,?)').run('m2', Buffer.alloc(4));
  src.close();
  assert.throws(() => publishOne(base, radio, 'other'));
  const result = new Database(radio);
  assert.deepEqual(result.prepare('SELECT search_fresh FROM tracks WHERE id=?').get('other'), { search_fresh: null });
  result.close();
});

test('Python delivery invokes real scoped TypeScript finalizer', { skip: !existsSync(resolve(process.cwd(), '../../../.venv-cutover-dev/bin/python')) }, () => {
  const python = resolve(process.cwd(), '../../../.venv-cutover-dev/bin/python');
  const maestro = resolve(process.cwd(), '../../maestro-cutover-candidate/src');
  const fullBase = join(state, 'pipeline.sqlite');
  const nav = join(state, 'nav.sqlite');
  const env = { ...process.env, PYTHONPATH: maestro };
  const setup = `
import sqlite3, sys
from datetime import datetime, timezone
from pathlib import Path
from maestro.pipeline import base, inbox_handoff
from maestro.pipeline.identity import file_sha256
database, nav, work = map(Path, sys.argv[1:])
root=work/'Radar'
root.mkdir(exist_ok=True)
target=root/'delivery.flac'
target.write_bytes(b'isolated delivery fixture')
st=root.stat(); digest=file_sha256(target)
with sqlite3.connect(database) as db:
    base.create_schema(db)
    db.execute(inbox_handoff.DDL)
    db.execute("INSERT INTO tracks(maestro_id,title,artist,file_sha256,provenance,imported_at) VALUES(?,?,?,?,?,?)",
               ('m-delivery','Scoped publication','Artist',digest,'measured','2026'))
    db.execute("INSERT INTO inbox_handoff(job_id,source,source_size,source_mtime_ns,source_ctime_ns,source_sha256,target,target_root,target_root_device,target_root_inode,state) VALUES(?,?,?,?,?,?,?,?,?,?,'processed')",
               ('job-delivery','/inbox/file.flac',1,1,1,digest,str(target),str(root),st.st_dev,st.st_ino))
    db.execute("INSERT INTO sync_file VALUES(?,?,?,'ok',?,NULL,?)",
               (str(target),target.stat().st_size,target.stat().st_mtime_ns,'m-delivery','2026'))
with sqlite3.connect(nav) as db:
    db.executescript('CREATE TABLE library(id INTEGER PRIMARY KEY,name TEXT); CREATE TABLE media_file(id TEXT PRIMARY KEY,library_id INTEGER,path TEXT,size INTEGER,missing INTEGER,updated_at TEXT);')
    db.execute("INSERT INTO library VALUES(1,'Radar')")
    db.execute("INSERT INTO media_file VALUES(?,1,?,?,0,?)",
               ('nav-delivery','delivery.flac',target.stat().st_size,datetime.fromtimestamp(target.stat().st_mtime,timezone.utc).isoformat()))
`;
  const prepared = spawnSync(python, ['-c', setup, fullBase, nav, state], { env, encoding: 'utf8' });
  assert.equal(prepared.status, 0, prepared.stderr);
  const radioDb = new Database(radio);
  radioDb.prepare('INSERT INTO tracks(id,title,artist,source,moods,search_fresh) VALUES(?,?,?,?,?,NULL)')
    .run('nav-delivery', 'Old title', 'Old artist', 'manual', '["calm"]');
  radioDb.close();
  const command = ['-m', 'maestro.pipeline.inbox_delivery', '--database', fullBase, '--radio', radio,
    '--navidrome', nav, '--job', 'job-delivery', '--library-name', 'Radar', '--controller', process.cwd()];
  const result = spawnSync(python, command, { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /complete/);
  const actual = new Database(radio);
  assert.deepEqual(actual.prepare('SELECT title,source,moods,search_fresh FROM tracks WHERE id=?').get('nav-delivery'),
    { title: 'Scoped publication', source: 'manual', moods: '["calm"]', search_fresh: 1 });
  actual.close();
});

test.after(async () => { await removeTempDir(state); });
