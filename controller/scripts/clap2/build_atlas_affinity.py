"""Build the frozen Atlas relative-affinity index; no neural inference.

Use the exact retained CLAP2 subset and validated interior identity vectors.
This is an optional, read-only evidence asset, not a classifier or live DB.
"""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import sqlite3
import zipfile

import numpy as np

GENERATION = 'clap2-medium:8e299e83c08a291711490105e82a345abadb5cdb:atlas-cpu-medium-5w-v1'
MEANS_SHA = 'fb1b72eee7d7bb250826b06c9f4290641fef4796f02530d2779b0f0d93a19f9e'
MEMBERS = {
    'ontology-input/concepts.json': '54a19694e273e9849d61552528da4ddfe67b936d3d50a517d8d0a6399fbb6cf4',
    'ontology-input/prompt_rows.json': '3a45d79f24c4b8697d3a045b187d47b4ba8b64689bd88d2135a4caadd6659e5b',
    'ontology-input/prompt_mapping.json': 'b2aaf1c8a19f5889896a94e0d4c03ec50d496fd289bcfa66903ee0c0403cbd3d',
    'ontology-input/unique_texts.json': '5996fd4919f14d1b52dc3deaab0ea860b152c8b60eb0dd84bd9df0b76208b93b',
    'vectors/clap2-medium_atlas_text.npz': '607f5250e8db03659298cc4a96889c5eb3c9c2cd2158c8d70c2ce3c74f41b5d1',
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def load(archive, means):
    with zipfile.ZipFile(archive) as z:
        members = {name: z.read(name) for name in MEMBERS}
    if any(digest(data) != MEMBERS[name] for name, data in members.items()):
        raise ValueError('Atlas member digest mismatch')
    concepts, rows, mapping, texts = [json.loads(members['ontology-input/' + n + '.json'])
                                     for n in ('concepts', 'prompt_rows', 'prompt_mapping', 'unique_texts')]
    with np.load(io.BytesIO(members['vectors/clap2-medium_atlas_text.npz']), allow_pickle=False) as f:
        vectors = f['text_l2']
        if not np.array_equal(f['text_row'], np.arange(7833)):
            raise ValueError('text index mismatch')
    raw = Path(means).read_bytes()
    if digest(raw) != MEANS_SHA:
        raise ValueError('identity archive digest mismatch')
    with np.load(io.BytesIO(raw), allow_pickle=False) as f:
        ids, audio = f['ids'], f['X']
    if (vectors.shape != (7833, 640) or audio.shape != (28126, 640) or len(ids) != len(set(ids))
            or len(ids) != len(audio) or len(concepts) != 3297 or len(rows) != len(mapping) or len(texts) != len(vectors)):
        raise ValueError('unexpected input shape')
    for v in (vectors, audio):
        if v.dtype != np.float32 or not np.isfinite(v).all() or not np.allclose(np.linalg.norm(v, axis=1), 1, atol=1e-5, rtol=0):
            raise ValueError('invalid normalized vectors')
    grouped = {c['concept_id']: set() for c in concepts}
    if len(grouped) != len(concepts):
        raise ValueError('duplicate concepts')
    for i, (r, m) in enumerate(zip(rows, mapping)):
        j = m['text_row']
        if not (r['row_index'] == m['row_index'] == i and r['prompt_id'] == m['prompt_id']
                and 0 <= j < len(texts) and texts[j]['text_row'] == j and texts[j]['text'] == r['prompt']):
            raise ValueError('prompt mapping mismatch')
        if r['kind'] == 'atlas_probe':
            grouped[r['concept']].add(j)
    # Mean of distinct normalized prompt vectors, NOT renormalized. Dot with
    # unit audio identity equals average signed prompt cosine (within FP error).
    probes = np.stack([vectors[sorted(grouped[c['concept_id']])].mean(axis=0, dtype=np.float64)
                       for c in concepts]).astype(np.float32)
    if any(not x for x in grouped.values()) or not np.isfinite(probes).all():
        raise ValueError('missing probes')
    return concepts, ids, audio, probes, grouped


def affinity_bits(audio, probes):
    # One concept batch at a time, bounded working memory. Inclusive cut at
    # the observed 90th percentile order statistic; ties may enlarge the tail.
    n, k = len(audio), len(probes)
    bits = np.zeros((n, (k + 7) // 8), dtype=np.uint8)
    thresholds, counts = [], []
    cut = int(np.ceil(.9 * n)) - 1
    for first in range(0, k, 64):
        scores = audio @ probes[first:first+64].T
        threshold = np.partition(scores, cut, axis=0)[cut]
        selected = scores >= threshold
        packed = np.packbits(selected, axis=1, bitorder='little')
        bits[:, first//8:first//8+packed.shape[1]] = packed
        thresholds.extend(float(x) for x in threshold)
        counts.extend(int(x) for x in selected.sum(axis=0))
    return bits, thresholds, counts


def build(archive, means, output):
    concepts, ids, audio, probes, grouped = load(archive, means)
    bits, thresholds, counts = affinity_bits(audio, probes)
    output = Path(output)
    if output.exists():
        raise FileExistsError(output)
    temp = output.with_name(output.name + '.building')
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    os.close(fd)
    try:
        with sqlite3.connect(temp) as db:
            db.executescript('''CREATE TABLE atlas_meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), manifest TEXT NOT NULL);
            CREATE TABLE atlas_concepts (ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, axis TEXT NOT NULL,
              kind TEXT NOT NULL, label TEXT NOT NULL, scope TEXT NOT NULL, variant_count INTEGER NOT NULL,
              threshold REAL NOT NULL, baseline_count INTEGER NOT NULL);
            CREATE TABLE atlas_recordings (id TEXT PRIMARY KEY, identity_sha256 TEXT NOT NULL, tail_bits BLOB NOT NULL) WITHOUT ROWID;''')
            manifest = dict(layout=1, generation=GENERATION, means_sha256=MEANS_SHA, members=MEMBERS,
                            recordings=len(ids), concepts=len(concepts), method='mean_distinct_prompt_cosine_inclusive_p90')
            db.execute('INSERT INTO atlas_meta VALUES (1,?)', (json.dumps(manifest, sort_keys=True),))
            db.executemany('INSERT INTO atlas_concepts VALUES (?,?,?,?,?,?,?,?,?)',
                           ((i,c['concept_id'],c['axis'],c['kind'],c['label'],c['scope'] or '',len(grouped[c['concept_id']]),thresholds[i],counts[i])
                            for i,c in enumerate(concepts)))
            db.executemany('INSERT INTO atlas_recordings VALUES (?,?,?)',
                           ((str(id_), digest(np.asarray(audio[i], dtype='<f4').tobytes()), bits[i].tobytes()) for i,id_ in enumerate(ids)))
            if db.execute('PRAGMA integrity_check').fetchone() != ('ok',):
                raise ValueError('integrity failure')
        # No overwrite if another process created the requested asset.
        os.link(temp, output)
    finally:
        temp.unlink(missing_ok=True)
    print(json.dumps(dict(recordings=len(ids), concepts=len(concepts), bytes=output.stat().st_size)))


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('atlas_subset'); p.add_argument('identity_npz'); p.add_argument('output')
    a = p.parse_args()
    build(a.atlas_subset, a.identity_npz, a.output)
