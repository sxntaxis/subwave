"""Pinned CLAP2 audio/text computation, independent of transport and storage.

Ported from qualified Musical Atlas run_benchmark.py (SHA256
5819eaeeaa1ff19258ffb7e8e4f0f5ad3e1dd2a419f1277b135f394f75ab066c)
and run_index.py (15e534cc533bcd15c047938e507fb504b7224159d4ae483b03b335350ce9130a).
The caller owns track identity and must supply a complete original audio file.
A local staging file's stat is NOT authoritative Navidrome provenance.
No automatic downloads, legacy fallback, resampling shortcuts or DB writes.
"""
from __future__ import annotations

import hashlib
from importlib.metadata import version
import math
import os
from pathlib import Path
import stat
from typing import Callable

import numpy as np
import soundfile as sf

GENERATION = 'clap2-medium:8e299e83c08a291711490105e82a345abadb5cdb:atlas-cpu-medium-5w-v1'
DIM = 640
ROLES = ('start', 'early', 'middle', 'late', 'finish')
FILES = {
    'open_clip_config.json': 'd0a4c65a0a9875c4eeabef2034264211958048a90aba4d8de936a08a7e6698fc',
    'open_clip_model.safetensors': '126db589ed577759336e83de7517d369102da85a4d15a74d1040989a46f52225',
    'open_clip_tiktoken/r50k_base.json': '0172ba9f641bb36aa5741bc3263a03f157e8d4bf84daf216b7491074edf5026f',
    'open_clip_tiktoken/r50k_base.tiktoken': '306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930',
}


def verify_snapshot(root: Path) -> None:
    # HF snapshots use symlinks to content-addressed blobs. Verify bytes, not
    # the directory name or an untrusted label. No model deserialization first.
    for relative, expected in FILES.items():
        with (root / relative).open('rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != expected:
                raise ValueError(f'CLAP2 snapshot hash mismatch: {relative}')


# Only the already qualified encoder environment is currently supported.
# Full environment lock and real model parity remain deployment evidence.
RUNTIME = {'open-clip-torch': '4.2.2', 'torch': '2.10.0+cpu',
           'torchaudio': '2.10.0+cpu', 'numpy': '2.5.5', 'soundfile': '0.14.0',
           'tiktoken': '0.14.0'}


def verify_runtime() -> None:
    for package, expected in RUNTIME.items():
        if version(package) != expected:
            raise ValueError(f'unqualified CLAP2 runtime package: {package}')


def role_intervals(source_frames: int, sample_rate_hz: int) -> list[tuple[int, int]]:
    if source_frames <= 0 or sample_rate_hz <= 0:
        raise ValueError('empty source or invalid sample rate')
    width = min(source_frames, round(10 * sample_rate_hz))
    last_start = source_frames - width
    starts = [0, *(max(0, min(last_start, round(f * source_frames - width / 2)))
                    for f in (0.2, 0.5, 0.8)), last_start]
    return [(start, start + width) for start in starts]


def _fingerprint(s: os.stat_result) -> tuple[int, int, int, int]:
    if not stat.S_ISREG(s.st_mode):
        raise ValueError('CLAP2 source must be a regular file')
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns


def decode_complete_file(path: Path) -> dict:
    """Only for a caller-admitted complete file; this is not a stream validator."""
    windows = []
    with path.open('rb') as handle:
        before = _fingerprint(os.fstat(handle.fileno()))
        with sf.SoundFile(handle, mode='r', closefd=False) as audio:
            n, rate, channels = int(len(audio)), int(audio.samplerate), int(audio.channels)
            if channels <= 0:
                raise ValueError('invalid channel count')
            intervals = role_intervals(n, rate)
            for start, end in intervals:
                audio.seek(start)
                block = audio.read(end - start, dtype='float32', always_2d=True)
                mono = block.mean(axis=1, dtype=np.float32)
                if mono.size != end - start or not np.isfinite(mono).all():
                    raise ValueError('empty, short or nonfinite decoded window')
                rms = float(np.sqrt(np.mean(np.square(mono, dtype=np.float64))))
                if not math.isfinite(rms):
                    raise ValueError('nonfinite decoded RMS')
                windows.append((start, end, mono, np.float32(rms)))
        if _fingerprint(os.fstat(handle.fileno())) != before or _fingerprint(path.stat()) != before:
            raise ValueError('source changed during decode')
    return {'frame_count': n, 'sample_rate': rate, 'channels': channels,
            'intervals': intervals, 'windows': windows, 'local_file_stat': before}


def normalize_rows(raw: np.ndarray, count: int) -> tuple[np.ndarray, np.ndarray]:
    # The historical audio encoder normalizes each one-row output independently;
    # text uses row-wise norms. Preserve raw norm separately at float32.
    if raw.dtype != np.float32 or raw.shape != (count, DIM) or not np.isfinite(raw).all():
        raise ValueError('invalid CLAP2 model output')
    norms = np.linalg.norm(raw, axis=1)
    if not np.isfinite(norms).all() or np.any(norms <= 0):
        raise ValueError('invalid CLAP2 normalization factor')
    vectors = (raw / norms[:, None]).astype(np.float32)
    if not np.isfinite(vectors).all() or not np.allclose(np.linalg.norm(vectors, axis=1), 1, rtol=0, atol=1e-5):
        raise ValueError('invalid normalized CLAP2 output')
    return vectors, norms.astype(np.float32)


class Encoder:
    """Backend callables produce raw CPU float32 encoder outputs. Only load()
    supplies the pinned model; injectable callables allow model-free unit tests.
    """
    def __init__(self, audio: Callable, text: Callable):
        self._audio = audio
        self._text = text

    @classmethod
    def load(cls, snapshot: Path) -> Encoder:
        # Run in the qualified, dedicated environment, not the legacy analyzer
        # interpreter. Offline flags must also be set at process launch.
        if os.environ.get('HF_HUB_OFFLINE') != '1' or os.environ.get('TRANSFORMERS_OFFLINE') != '1':
            raise ValueError('offline model process environment required')
        verify_runtime()
        verify_snapshot(snapshot)
        import torch
        import open_clip
        local_name = 'local-dir:' + str(snapshot.resolve())
        model, processor = open_clip.create_model_from_pretrained(local_name, device='cpu')
        model = model.eval()
        tokenizer = open_clip.get_tokenizer(local_name)
        if int(model.embed_dim) != DIM or any(p.device.type != 'cpu' or p.dtype != torch.float32 for p in model.parameters()):
            raise ValueError('incompatible CLAP2 model precision, device or dimension')
        if getattr(processor, 'is_naflex_transform_factory', False):
            processor = processor(max_seq_len=int(model.audio.cfg.audio_seq_len))

        def output(value):
            # The qualified OpenCLIP calls return a Tensor. Fail on a changed
            # API rather than guessing which hidden representation to use.
            if not isinstance(value, torch.Tensor) or value.dtype != torch.float32:
                raise ValueError('unexpected CLAP2 encoder output type or precision')
            return value.detach().cpu().numpy()

        def audio(mono, rate):
            wave = torch.from_numpy(np.asarray(mono, dtype=np.float32)).unsqueeze(0)
            spec = processor((wave, int(rate)))
            batch = {k: (v.unsqueeze(0) if isinstance(v, torch.Tensor)
                         else torch.as_tensor([v], dtype=torch.bool)) for k, v in spec.items()}
            with torch.inference_mode():
                return output(model.encode_audio(batch, normalize=False))

        def text(texts):
            with torch.inference_mode():
                return output(model.encode_text(tokenizer(texts), normalize=False))

        return cls(audio, text)

    def encode_file(self, path: Path) -> dict:
        decoded = decode_complete_file(path)
        results = {}
        vectors, norms = [], []
        for start, end, mono, _ in decoded['windows']:
            key = (start, end)
            if key not in results:
                raw = self._audio(mono, decoded['sample_rate'])
                # Match run_index.py exactly: np.linalg.norm(raw[0]), NOT a
                # batched norm that can change float32 accumulation order.
                if raw.dtype != np.float32 or raw.shape != (1, DIM) or not np.isfinite(raw).all():
                    raise ValueError('invalid CLAP2 audio output')
                norm = float(np.linalg.norm(raw[0]))
                if not math.isfinite(norm) or norm <= 0:
                    raise ValueError('invalid CLAP2 audio norm')
                vec = (raw[0] / norm).astype(np.float32)
                if not np.isfinite(vec).all() or abs(float(np.linalg.norm(vec)) - 1) > 1e-5:
                    raise ValueError('invalid normalized audio vector')
                results[key] = vec, np.float32(norm)
            vec, norm = results[key]
            vectors.append(vec.copy())
            norms.append(norm)
        if _fingerprint(path.stat()) != decoded['local_file_stat']:
            raise ValueError('source changed during encoding')
        matrix = np.stack(vectors).astype(np.float32)
        mean = matrix[None, 1:4].mean(axis=1)
        norm = np.linalg.norm(mean, axis=1)
        if not np.isfinite(norm).all() or np.any(norm <= 0):
            raise ValueError('invalid interior mean')
        identity = (mean / norm[:, None])[0].astype(np.float32)
        if not np.isfinite(identity).all() or abs(float(np.linalg.norm(identity)) - 1) > 1e-5:
            raise ValueError('invalid normalized identity')
        return {'generation': GENERATION, 'audio_l2': matrix,
                'audio_raw_norm': np.asarray(norms, dtype=np.float32),
                'identity_l2': identity,
                'start_frame': np.asarray([x[0] for x in decoded['intervals']], dtype=np.int64),
                'end_frame': np.asarray([x[1] for x in decoded['intervals']], dtype=np.int64),
                'sample_rate_hz': decoded['sample_rate'], 'source_frames': decoded['frame_count'],
                'source_channels': decoded['channels'],
                'rms_linear': np.asarray([x[3] for x in decoded['windows']], dtype=np.float32)}

    def encode_texts(self, texts: list[str]) -> dict:
        if not texts or any(not isinstance(t, str) or not t.strip() for t in texts):
            raise ValueError('nonempty CLAP2 text queries required')
        # Historical text-only controls used batches of eight; avoid a large
        # monolithic forward. Text content is unchanged (no added prefix).
        vectors, norms = [], []
        for offset in range(0, len(texts), 8):
            batch = texts[offset:offset + 8]
            v, n = normalize_rows(self._text(batch), len(batch))
            vectors.append(v)
            norms.append(n)
        return {'generation': GENERATION, 'text_l2': np.concatenate(vectors),
                'text_raw_norm': np.concatenate(norms)}
