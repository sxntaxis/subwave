"""Private host-side supervisor for the already qualified CLAP2 interpreter.

One connection owns one encoder process; disconnect kills/reaps that process.
The socket directory must be private and provisioned by the operator. No model
loads, data paths, or credentials are supplied by the controller's environment.
"""
import argparse
import asyncio
import os
from pathlib import Path
import signal
import sys


async def serve(socket_path: Path, worker: Path):
    busy = False
    clients = set()

    async def handle(reader, writer):
        nonlocal busy
        if busy:
            writer.close()
            await writer.wait_closed()
            return
        busy = True
        task = asyncio.current_task()
        clients.add(task)
        child = None
        pumps = []
        try:
            child = await asyncio.create_subprocess_exec(
                sys.executable, str(worker), stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                env={**os.environ, 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1'},
            )

            async def pump(source, destination):
                while data := await source.read(65536):
                    destination.write(data)
                    await destination.drain()

            pumps = [asyncio.create_task(pump(reader, child.stdin)),
                     asyncio.create_task(pump(child.stdout, writer))]
            await asyncio.wait(pumps, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for p in pumps:
                p.cancel()
            if pumps:
                await asyncio.gather(*pumps, return_exceptions=True)
            if child is not None:
                if child.returncode is None:
                    try:
                        child.kill()
                    except ProcessLookupError:
                        pass
                # Drain any residual stdout and reap before admitting another client.
                await child.communicate()
            writer.close()
            try:
                await writer.wait_closed()
            except (BrokenPipeError, ConnectionError):
                pass
            busy = False
            clients.discard(task)

    if socket_path.exists() or socket_path.is_symlink():
        raise FileExistsError('Socket path already exists; do not overwrite it')
    if not socket_path.is_absolute() or not socket_path.parent.is_dir():
        raise ValueError('Private absolute socket directory required')
    parent = socket_path.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('Socket directory must be owned by the service UID and private')
    old_umask = os.umask(0o177)
    try:
        server = await asyncio.start_unix_server(handle, path=str(socket_path))
    finally:
        os.umask(old_umask)
    stop = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    try:
        async with server:
            await stop.wait()
    finally:
        server.close()
        await server.wait_closed()
        for task in list(clients):
            task.cancel()
        await asyncio.gather(*list(clients), return_exceptions=True)
        socket_path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('socket', type=Path)
    args = parser.parse_args()
    # Fail at service startup for missing provisioning, without loading weights.
    for key in ('SUBWAVE_CLAP2_COMPLETE_ROOT', 'SUBWAVE_CLAP2_SNAPSHOT'):
        path = Path(os.environ[key])
        if not path.is_absolute() or not path.is_dir():
            raise ValueError('Invalid private encoder directory')
    asyncio.run(serve(args.socket, Path(__file__).with_name('encoder_worker.py')))


if __name__ == '__main__':
    main()
