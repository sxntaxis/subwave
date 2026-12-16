import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf

import encoder


class EncoderTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / 'fixture.wav'
        self.calls = []

    def tearDown(self):
        self.temp.cleanup()

    def write(self, seconds=60, rate=8000):
        n = int(seconds * rate)
        left = np.arange(n, dtype=np.float32) / n
        sf.write(self.path, np.stack([left, left * .5], axis=1), rate, subtype='FLOAT')

    def audio(self, mono, rate):
        self.calls.append((mono.copy(), rate))
        out = np.zeros((1, 640), dtype=np.float32)
        out[0, len(self.calls) - 1] = 3
        return out

    def text(self, texts):
        out = np.zeros((len(texts), 640), dtype=np.float32)
        out[:, 0] = 2
        return out

    def test_five_windows_and_exact_mean(self):
        self.write()
        result = encoder.Encoder(self.audio, self.text).encode_file(self.path)
        self.assertEqual(result['generation'], encoder.GENERATION)
        self.assertEqual(result['source_frames'], 480000)
        self.assertEqual(result['sample_rate_hz'], 8000)
        self.assertEqual(result['source_channels'], 2)
        np.testing.assert_array_equal(result['start_frame'], [0, 56000, 200000, 344000, 400000])
        np.testing.assert_array_equal(result['end_frame'], result['start_frame'] + 80000)
        self.assertEqual(len(self.calls), 5)
        for j, (mono, rate) in enumerate(self.calls):
            self.assertEqual(rate, 8000)
            self.assertEqual(mono.shape, (80000,))
            start = result['start_frame'][j]
            expected = np.arange(start, start + 80000, dtype=np.float32) / 480000
            expected = np.stack([expected, expected * .5], axis=1).mean(axis=1, dtype=np.float32)
            np.testing.assert_array_equal(mono, expected)
            self.assertEqual(result['rms_linear'][j], np.float32(np.sqrt(np.mean(np.square(expected, dtype=np.float64)))))
        self.assertEqual(result['audio_l2'].dtype, np.float32)
        np.testing.assert_array_equal(result['audio_raw_norm'], np.full(5, 3, np.float32))
        expected = result['audio_l2'][None, 1:4].mean(axis=1)
        expected /= np.linalg.norm(expected, axis=1)[:, None]
        np.testing.assert_array_equal(result['identity_l2'], expected[0])
        self.assertEqual(result['identity_l2'][0], 0)
        self.assertEqual(result['identity_l2'][4], 0)

    def test_short_track_deduplicates_forward_not_roles(self):
        self.write(seconds=2)
        result = encoder.Encoder(self.audio, self.text).encode_file(self.path)
        self.assertEqual(len(self.calls), 1)
        np.testing.assert_array_equal(result['start_frame'], [0]*5)
        np.testing.assert_array_equal(result['end_frame'], [16000]*5)
        np.testing.assert_array_equal(result['audio_l2'], np.repeat(result['audio_l2'][:1], 5, axis=0))

    def test_bad_outputs_and_source_drift(self):
        self.write(seconds=1)
        for raw in [np.zeros((1,640),np.float32), np.ones((1,512),np.float32), np.ones((1,640),np.float64), np.full((1,640),np.nan,np.float32)]:
            with self.assertRaises(ValueError):
                encoder.Encoder(lambda *_:raw, self.text).encode_file(self.path)
        def mutate(*args):
            with self.path.open('ab') as f:
                f.write(b'changed')
            return self.audio(*args)
        with self.assertRaisesRegex(ValueError, 'changed during encoding'):
            encoder.Encoder(mutate, self.text).encode_file(self.path)

    def test_text_batch_order_and_generation(self):
        batches = []
        def encode_text(texts):
            batches.append(texts.copy())
            raw = np.zeros((len(texts),640),np.float32)
            for i,t in enumerate(texts): raw[i,int(t.strip())] = 2
            return raw
        texts = [f' {i} ' for i in range(19)]
        result = encoder.Encoder(self.audio, encode_text).encode_texts(texts)
        self.assertEqual([len(b) for b in batches], [8,8,3])
        self.assertEqual(sum(batches, []), texts)
        self.assertEqual(result['generation'], encoder.GENERATION)
        np.testing.assert_array_equal(result['text_l2'].argmax(axis=1), np.arange(19))
        np.testing.assert_array_equal(result['text_raw_norm'], np.full(19,2,np.float32))
        for bad in [[], [''], ['  '], [1]]:
            with self.assertRaises(ValueError): encoder.Encoder(self.audio, encode_text).encode_texts(bad)

    def test_hash_gate_and_offline_gate(self):
        self.path.write_bytes(b'pinned')
        with patch.object(encoder, 'FILES', {self.path.name:hashlib.sha256(b'pinned').hexdigest()}):
            encoder.verify_snapshot(self.path.parent)
            self.path.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'hash mismatch'):
                encoder.verify_snapshot(self.path.parent)
        with patch.dict('os.environ', {}, clear=True):
            with self.assertRaisesRegex(ValueError, 'offline'):
                encoder.Encoder.load(self.path.parent)

    def test_frame_rounding_matches_python(self):
        self.assertEqual(encoder.role_intervals(103, 1), [(0,10),(16,26),(46,56),(77,87),(93,103)])

if __name__ == '__main__': unittest.main()
