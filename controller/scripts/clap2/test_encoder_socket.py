"""Actual private socket and Node relay, with a model-free child fixture."""
import asyncio
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

from encoder_socket import serve


@unittest.skipUnless(shutil.which('node'), 'Node required for actual relay')
class SocketTest(unittest.IsolatedAsyncioTestCase):
    async def test_relay_busy_disconnect_reaps_and_reconnects(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            socket = root / 'worker.sock'
            worker = root / 'fixture.py'
            worker.write_text('import os,sys\nprint(os.getpid(),flush=True)\nfor line in sys.stdin:\n print(line.rstrip(),flush=True)\n')
            server = asyncio.create_task(serve(socket, worker))
            relay = Path(__file__).with_name('encoder_socket_relay.mjs')
            child = None
            try:
                for _ in range(100):
                    if socket.exists(): break
                    await asyncio.sleep(.02)
                self.assertEqual(socket.stat().st_mode & 0o777, 0o600)
                child = await asyncio.create_subprocess_exec('node', str(relay), str(socket), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
                pid = int(await asyncio.wait_for(child.stdout.readline(), 3))
                child.stdin.write(b'query\n')
                await child.stdin.drain()
                self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 3), b'query\n')
                reader, writer = await asyncio.open_unix_connection(str(socket))
                self.assertEqual(await asyncio.wait_for(reader.read(), 3), b'')
                writer.close(); await writer.wait_closed()
                child.kill(); await child.wait()
                for _ in range(100):
                    try: os.kill(pid, 0)
                    except ProcessLookupError: break
                    await asyncio.sleep(.02)
                else: self.fail('Encoder process was not reaped after relay cancellation')
                reader, writer = await asyncio.open_unix_connection(str(socket))
                next_pid = int(await asyncio.wait_for(reader.readline(), 3))
                self.assertNotEqual(next_pid, pid)
                writer.close(); await writer.wait_closed()
            finally:
                if child is not None and child.returncode is None:
                    child.kill(); await child.wait()
                server.cancel()
                await asyncio.gather(server, return_exceptions=True)
            self.assertFalse(socket.exists())
            # Restore signal handlers installed by the fixture service.
            import signal
            for sig in (signal.SIGINT, signal.SIGTERM):
                asyncio.get_running_loop().remove_signal_handler(sig)


if __name__ == '__main__': unittest.main()
