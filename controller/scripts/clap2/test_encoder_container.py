import os
from pathlib import Path
import socket
import tempfile
import unittest

from encoder_container import exclusive_socket


class ContainerLifecycleTest(unittest.TestCase):
    def test_exclusive_and_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'encoder.sock'
            with exclusive_socket(path):
                with self.assertRaises(BlockingIOError):
                    with exclusive_socket(path): pass
                with socket.socket(socket.AF_UNIX) as server:
                    server.bind(str(path))
            self.assertTrue(path.exists())
            with exclusive_socket(path):
                self.assertFalse(path.exists())

    def test_refuse_live_socket_and_non_socket(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'encoder.sock'
            with socket.socket(socket.AF_UNIX) as server:
                server.bind(str(path)); server.listen()
                with self.assertRaises(RuntimeError):
                    with exclusive_socket(path): pass
                self.assertTrue(path.exists())
            path.unlink()
            path.write_text('preserve')
            with self.assertRaises(ValueError):
                with exclusive_socket(path): pass
            self.assertEqual(path.read_text(), 'preserve')

    def test_refuse_symlink_and_public_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); path = root / 'encoder.sock'
            path.symlink_to(root / 'missing')
            with self.assertRaises(ValueError):
                with exclusive_socket(path): pass
            path.unlink(); os.chmod(root, 0o755)
            with self.assertRaises(ValueError):
                with exclusive_socket(path): pass


if __name__ == '__main__': unittest.main()
