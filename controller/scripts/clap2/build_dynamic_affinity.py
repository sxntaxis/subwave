"""Derive immutable runtime probes from the same measured Atlas and R9 inputs."""
import argparse
import base64
import io
import json
from pathlib import Path
import zipfile

import numpy as np
from build_atlas_affinity import load, digest

CAPTION_SHA = '64ad714d3a6cbdd1af9c4809b23b858126383515a9f9e1516024b79b649e9f67'


def build(ontology, means, affinity, feedback, atlas_output, caption_output):
    _, ids, audio, probes, _ = load(ontology, means)
    raw = Path(affinity).read_bytes()
    if digest(raw) != CAPTION_SHA:
        raise ValueError('unexpected caption affinity input')
    asset = json.loads(raw)
    feedback_raw = Path(feedback).read_bytes()
    if digest(feedback_raw) != asset['sources']['R9_DESCRIPTION_FEEDBACK_RESULTS.zip']:
        raise ValueError('unexpected feedback input')
    with zipfile.ZipFile(io.BytesIO(feedback_raw)) as z:
        texts = {r['text_row']: r['text'] for r in json.loads(z.read('unique_texts.json'))}
        with np.load(io.BytesIO(z.read('clap2-medium_atlas_text.npz')), allow_pickle=False) as f:
            vectors = dict(zip(f['text_row'], f['text_l2']))
    byid = {str(t): i for i, t in enumerate(ids)}
    byshow = {}
    captions = {}
    for p in asset['pools']:
        row = p['textRow']
        text, vector = texts[row], vectors[row]
        if (text != p['acousticCaption'] or digest(text.encode()) != p['textSha256'] or
                vector.dtype != np.float32 or vector.shape != (640,) or not np.isfinite(vector).all() or
                abs(np.linalg.norm(vector) - 1) > 1e-5):
            raise ValueError('invalid caption vector')
        byshow[p['draftShowId']] = vector
        captions[p['textSha256']] = base64.b64encode(vector.astype('<f4').tobytes()).decode('ascii')
    error = max(abs(float(audio[byid[r['trackId']]] @ byshow[r['draftShowId']]) - r['cosine']) for r in asset['rows'])
    if len(byshow) != 63 or len(asset['rows']) != 26618 or error > 1e-5:
        raise ValueError('caption parity failure')
    with open(atlas_output, 'xb') as f:
        f.write(probes.astype('<f4').tobytes())
    with open(caption_output, 'x') as f:
        f.write(json.dumps(captions, sort_keys=True, separators=(',', ':')) + '\n')
    print(json.dumps(dict(atlas_sha=digest(Path(atlas_output).read_bytes()), caption_sha=digest(Path(caption_output).read_bytes()), max_caption_error=error)))

if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    for name in ('ontology', 'means', 'affinity', 'feedback', 'atlas_output', 'caption_output'):
        p.add_argument(name)
    build(**vars(p.parse_args()))
