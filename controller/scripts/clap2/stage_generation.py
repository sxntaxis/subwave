#!/usr/bin/env python3
"""Build an inactive, portable CLAP2 generation SQLite artifact. Never open live state."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import zipfile

import numpy as np

VECTOR_SHA = '88ce37b9fb09f590a5a423b758fa8e3c29d50b5dc17f8bbd87785358a78c7df7'
REPORT_SHA = 'daf00d2d4a2b821aeaef4f88b5ca1f5a5e547960b4252aea2697f88753c7c516'
MEAN_SHA = 'fb1b72eee7d7bb250826b06c9f4290641fef4796f02530d2779b0f0d93a19f9e'
MANIFEST_SHA = 'f93e689b350dddebce211e43638d027a2ac62c511dd7d25b0fac161887ec0a1c'
INVENTORY_SHA = 'ab9c42f18e606544003d4b691664d32bef1eefb5cc7e8fc24038c308bd880ce6'
GENERATION = 'clap2-medium:8e299e83c08a291711490105e82a345abadb5cdb:atlas-cpu-medium-5w-v1'
MODEL = {'repo': 'laion/clap2-medium-audioxl-s1B', 'revision': '8e299e83c08a291711490105e82a345abadb5cdb', 'checkpoint_sha256': '126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225', 'dimension': 640, 'dtype': 'float32'}
ROLES = ('start', 'early', 'middle', 'late', 'finish')
SCHEMA = '''
CREATE TABLE generation (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation_id TEXT NOT NULL,
  manifest_json TEXT NOT NULL, provenance_json TEXT NOT NULL
) STRICT;
CREATE TABLE recordings (
  id TEXT PRIMARY KEY, library TEXT NOT NULL, historical_state TEXT NOT NULL,
  historical_reason TEXT, source_device_id TEXT NOT NULL, source_file_id TEXT NOT NULL,
  source_size_bytes TEXT NOT NULL, source_mtime_ns TEXT NOT NULL,
  source_frames INTEGER, sample_rate_hz INTEGER, source_channels INTEGER,
  identity_f32le BLOB,
  CHECK ((historical_state='complete' AND source_frames IS NOT NULL AND source_frames>0
    AND sample_rate_hz IS NOT NULL AND sample_rate_hz>0 AND source_channels IS NOT NULL
    AND source_channels>0 AND identity_f32le IS NOT NULL AND length(identity_f32le)=2560)
    OR (historical_state='unreadable' AND source_frames IS NULL AND sample_rate_hz IS NULL
    AND source_channels IS NULL AND identity_f32le IS NULL))
) STRICT;
CREATE TABLE windows (
  id TEXT NOT NULL REFERENCES recordings(id), ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 4),
  start_frame INTEGER NOT NULL CHECK(start_frame>=0), end_frame INTEGER NOT NULL CHECK(end_frame>start_frame),
  raw_norm REAL NOT NULL CHECK(raw_norm>0), rms_linear REAL NOT NULL CHECK(rms_linear>=0),
  vector_f32le BLOB NOT NULL CHECK(length(vector_f32le)=2560), PRIMARY KEY(id,ordinal)
) STRICT;
'''


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with open(path, 'rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def vector_blob(v):
    require(v.shape == (640,) and v.dtype == np.float32, 'wrong vector shape/dtype')
    require(np.isfinite(v).all() and abs(float(np.linalg.norm(v))-1) <= 1e-5, 'invalid vector')
    return v.astype('<f4', copy=False).tobytes()


def add_recording(db, row, mean=None, a=None, i=None):
    state = row['state']
    require(state in ('complete', 'unreadable'), 'unknown historical state')
    base = (row['track_id'], row['library'], state, row['reason'],
            *(str(row[k]) for k in ('source_device_id','source_file_id','source_size_bytes','source_mtime_ns')))
    if state == 'unreadable':
        require(mean is None and a is None, 'unavailable row has evidence')
        db.execute('INSERT INTO recordings VALUES (?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL)', base)
        return
    require(a is not None and mean is not None and i is not None, 'complete row missing evidence')
    n, rate, channels = (int(a[k][i]) for k in ('source_frames','sample_rate_hz','source_channels'))
    require(n>0 and rate>0 and channels>0, 'invalid source dimensions')
    w = min(n, 10*rate); last = n-w
    starts = [0, *[max(0,min(last,round(f*n-w/2))) for f in (.2,.5,.8)], last]
    require(a['start_frame'][i].tolist()==starts and a['end_frame'][i].tolist()==[s+w for s in starts], 'window policy mismatch')
    db.execute('INSERT INTO recordings VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', (*base,n,rate,channels,vector_blob(mean)))
    for j, start in enumerate(starts):
        norm, rms = float(a['audio_raw_norm'][i,j]), float(a['rms_linear'][i,j])
        require(np.isfinite(norm) and norm>0 and np.isfinite(rms) and rms>=0, 'invalid window measurements')
        db.execute('INSERT INTO windows VALUES (?,?,?,?,?,?,?)', (row['track_id'],j,start,start+w,norm,rms,vector_blob(a['audio_l2'][i,j])))


def check_counts(db, complete, unavailable):
    require(db.execute("SELECT count(*) FROM recordings WHERE historical_state='complete'").fetchone()[0]==complete, 'complete count mismatch')
    require(db.execute("SELECT count(*) FROM recordings WHERE historical_state='unreadable'").fetchone()[0]==unavailable, 'unavailable count mismatch')
    require(db.execute('SELECT count(*) FROM windows').fetchone()[0]==5*complete, 'window count mismatch')
    require(not db.execute('''SELECT r.id FROM recordings r LEFT JOIN windows w ON w.id=r.id GROUP BY r.id
      HAVING count(w.ordinal) != CASE WHEN r.historical_state='complete' THEN 5 ELSE 0 END LIMIT 1''').fetchone(), 'incomplete window set')
    require(not db.execute('PRAGMA foreign_key_check').fetchone(), 'foreign key failure')
    require(db.execute('PRAGMA quick_check').fetchall()==[('ok',)], 'SQLite quick_check failed')


def build(vectors, report, means, out):
    # No live DB, media paths, credentials, inference or external services.
    for path, expected in ((vectors,VECTOR_SHA),(report,REPORT_SHA),(means,MEAN_SHA)):
        require(file_sha(path)==expected, 'input archive hash mismatch: '+path.name)
    with zipfile.ZipFile(report) as z:
        manifest_raw=z.read('manifest.json'); inventory_raw=z.read('inventory_redacted.jsonl')
    require(sha(manifest_raw)==MANIFEST_SHA and sha(inventory_raw)==INVENTORY_SHA, 'manifest/inventory hash mismatch')
    m=json.loads(manifest_raw); rows=[json.loads(l) for l in inventory_raw.splitlines()]
    inv={r['track_id']:r for r in rows}
    require(len(inv)==len(rows)==28172, 'inventory count/duplicate mismatch')
    require(all(m['model'][k]==v for k,v in MODEL.items()) and m['window_roles_in_order']==list(ROLES), 'model/window mismatch')
    complete={k for k,r in inv.items() if r['state']=='complete'}
    require(len(complete)==28126 and len(m['chunks'])==221, 'unexpected generation counts')
    with np.load(means,allow_pickle=False) as data:
        ids=data['ids'].tolist(); matrix=data['X']
    offsets={k:i for i,k in enumerate(ids)}
    require(len(ids)==len(offsets)==28126 and set(ids)==complete and matrix.shape==(28126,640) and matrix.dtype==np.float32, 'mean matrix mismatch')
    os.umask(0o077)
    out.mkdir(mode=0o700, parents=False, exist_ok=False)
    # A failed run never publishes a completed database. Leave no half-built DB.
    temp=out/'generation.building.sqlite'; target=out/'generation.sqlite'
    try:
        db=sqlite3.connect(temp)
        try:
            db.execute('PRAGMA foreign_keys=ON')
            db.executescript(SCHEMA)
            provenance={'archive_sha256':VECTOR_SHA,'report_sha256':REPORT_SHA,'mean_sha256':MEAN_SHA,
                'manifest_sha256':MANIFEST_SHA,'inventory_sha256':INVENTORY_SHA,
                'admission':'owner-attested unchanged; prior 1000/1000 stat sample, not per-row freshness proof',
                'identity_aggregation':'normalized mean of normalized early/middle/late; exact validated staged bytes',
                'status':'inactive-staging-only','layout_version':1,'vector_encoding':'float32-little-endian'}
            with db:
                db.execute('INSERT INTO generation VALUES (1,?,?,?)',(GENERATION,manifest_raw.decode(),json.dumps(provenance,sort_keys=True)))
                seen=set()
                with zipfile.ZipFile(vectors) as z:
                    names=z.namelist(); require(len(names)==len(set(names)), 'duplicate archive member')
                    require({n for n in names if n.startswith('chunks/') and n.endswith('.npz')}=={c['path'] for c in m['chunks']}, 'chunk set mismatch')
                    for c in m['chunks']:
                        raw=z.read(c['path']); require(len(raw)==c['bytes'] and sha(raw)==c['sha256'], 'chunk integrity mismatch')
                        with np.load(io.BytesIO(raw),allow_pickle=False) as data:
                            chunk_ids=data['track_id'].tolist()
                            require(chunk_ids==c['track_ids'] and len(chunk_ids)==c['track_count'], 'chunk IDs mismatch')
                            a={k:data[k] for k in data.files if k!='track_id'}
                        require(a['audio_l2'].shape==(len(chunk_ids),5,640), 'window matrix mismatch')
                        for i,k in enumerate(chunk_ids):
                            require(k in complete and k not in seen, 'unexpected or duplicate ID')
                            add_recording(db,inv[k],matrix[offsets[k]],a,i); seen.add(k)
                require(seen==complete,'missing complete ID')
                for k in sorted(set(inv)-complete):
                    add_recording(db,inv[k])
                check_counts(db,28126,46)
        finally:
            db.close()
        os.replace(temp,target)
        result={'status':'INACTIVE_GENERATION_STAGED','generation':GENERATION,'complete':28126,'unavailable':46,'windows':140630,'database_sha256':file_sha(target),'database_bytes':target.stat().st_size,'provenance':provenance}
        (out/'stage-report.json').write_text(json.dumps(result,indent=2)+'\n')
        print(json.dumps(result,indent=2))
    except BaseException:
        for p in (temp,Path(str(temp)+'-journal'),target,out/'stage-report.json'):
            p.unlink(missing_ok=True)
        raise


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    for key in ('vectors','report','means','out'):
        p.add_argument('--'+key,type=Path,required=True)
    a=p.parse_args(); build(a.vectors,a.report,a.means,a.out)
