"""Private JSONL adapter for the pinned encoder; no HTTP listener or DB access.

One in-flight request, lazy load, process owned by the existing analyzer
supervision layer in the eventual integrated candidate. No autonomous jobs.
Launch only in the qualified venv with an operator-owned complete-file staging
root and immutable pinned model snapshot. Admission/track identity is the
parent's responsibility; this worker never interprets Navidrome paths.
"""
import json
import os
from pathlib import Path
import sys

import numpy as np

from encoder import DIM, GENERATION, Encoder


class Worker:
    def __init__(self, root, load):
        self.root = Path(root).resolve(strict=True)
        self.load = load
        self.encoder = None

    def get(self):
        if self.encoder is None:
            self.encoder = self.load()
        return self.encoder

    def request(self, req):
        if not isinstance(req, dict):
            return {'id': None, 'ok': False, 'error': 'invalid_request'}
        rid = req.get('id')
        if not isinstance(rid, str) or not rid or len(rid) > 128:
            return {'id': None, 'ok': False, 'error': 'invalid_request_id'}
        failure = {'id': rid, 'ok': False}
        if req.get('generation') != GENERATION:
            return {**failure, 'error': 'incompatible_generation'}
        op = req.get('op')
        if op == 'clap2.text':
            texts = req.get('texts')
            if not isinstance(texts, list) or not 1 <= len(texts) <= 64 or not all(isinstance(t, str) and t.strip() for t in texts):
                return {**failure, 'error': 'invalid_texts'}
            try:
                result = self.get().encode_texts(texts)
            except Exception:
                return {**failure, 'error': 'text_encoding_failed'}
        elif op == 'clap2.audio':
            # This is a private, trusted parent boundary. Its assertion alone
            # cannot prove complete original media; parent must verify raw
            # transfer and expected source bytes before submitting this job.
            if req.get('complete') is not True or not isinstance(req.get('path'), str):
                return {**failure, 'error': 'complete_file_required'}
            size = req.get('expectedBytes')
            if type(size) is not int or size <= 0:
                return {**failure, 'error': 'expected_source_size_required'}
            try:
                path = Path(req['path']).resolve(strict=True)
                if not path.is_relative_to(self.root) or not path.is_file():
                    return {**failure, 'error': 'invalid_staging_file'}
                if path.stat().st_size != size:
                    return {**failure, 'error': 'source_size_mismatch'}
                result = self.get().encode_file(path)
                if path.stat().st_size != size:
                    return {**failure, 'error': 'source_size_mismatch'}
            except Exception:
                return {**failure, 'error': 'audio_encoding_failed'}
        else:
            return {**failure, 'error': 'invalid_operation'}
        # Decimal JSON roundtrips float32 exactly when converted back to
        # Float32Array. No rounding, no scalar score substitution.
        return {'id': rid, 'ok': True, **{k: v.tolist() if isinstance(v, np.ndarray) else v for k, v in result.items()}}


def emit(value):
    print(json.dumps(value, allow_nan=False, separators=(',', ':')), flush=True)


def main():
    # Offline flags are set by the parent before launch. Model loading is lazy.
    root = os.environ['SUBWAVE_CLAP2_COMPLETE_ROOT']
    snapshot = Path(os.environ['SUBWAVE_CLAP2_SNAPSHOT'])
    worker = Worker(root, lambda: Encoder.load(snapshot))
    emit({'ready': True, 'generation': GENERATION, 'dimension': DIM,
          'model_loaded': False})
    for line in sys.stdin:
        try:
            req = json.loads(line)
        except (ValueError, RecursionError):
            emit({'id': None, 'ok': False, 'error': 'invalid_json'})
            continue
        emit(worker.request(req))


if __name__ == '__main__':
    main()
