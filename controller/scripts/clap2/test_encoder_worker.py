from pathlib import Path
import tempfile
import unittest

import numpy as np

from encoder import GENERATION
from encoder_worker import Worker


class FakeEncoder:
    def encode_file(self, path):
        return {'generation': GENERATION, 'audio_l2': np.ones((5, 640), np.float32)}
    def encode_texts(self, texts):
        return {'generation': GENERATION, 'text_l2': np.ones((len(texts), 640), np.float32)}


class WorkerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / 'stage'
        self.root.mkdir()
        self.path = self.root / 'fixture.flac'
        self.path.write_bytes(b'fixture')
        self.loads = 0
        def load():
            self.loads += 1
            return FakeEncoder()
        self.worker = Worker(self.root, load)
        self.audio = dict(id='r1', generation=GENERATION, op='clap2.audio',
                          complete=True, path=str(self.path), expectedBytes=7)

    def tearDown(self): self.temp.cleanup()

    def test_admission_and_single_load(self):
        for req in [dict(self.audio, complete=False), dict(self.audio, expectedBytes=6), dict(self.audio, generation='legacy'), dict(self.audio, expectedBytes=True)]:
            self.assertFalse(self.worker.request(req)['ok'])
        self.assertEqual(self.loads, 0)
        reply = self.worker.request(self.audio)
        self.assertTrue(reply['ok']); self.assertEqual(reply['id'], 'r1')
        self.assertEqual(len(reply['audio_l2']), 5)
        text = self.worker.request(dict(id='r2', generation=GENERATION, op='clap2.text', texts=['texture']))
        self.assertTrue(text['ok']); self.assertEqual(len(text['text_l2'][0]), 640)
        self.assertEqual(self.loads, 1)

    def test_no_path_escape(self):
        outside = self.root.parent / 'private'
        outside.write_bytes(b'fixture')
        alias = self.root / 'alias'
        alias.symlink_to(outside)
        for path in (outside, alias):
            self.assertEqual(self.worker.request(dict(self.audio, path=str(path)))['error'], 'invalid_staging_file')
        self.assertEqual(self.loads, 0)

    def test_failure_does_not_publish_path_or_vectors(self):
        def fail(): raise RuntimeError('secret/path')
        reply = Worker(self.root, fail).request(self.audio)
        self.assertEqual(reply, {'id':'r1','ok':False,'error':'audio_encoding_failed'})

if __name__ == '__main__': unittest.main()
