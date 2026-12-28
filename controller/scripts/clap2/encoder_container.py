"""Container lifecycle wrapper: recover only an abandoned private socket.

All instances sharing this dedicated IPC directory must use this lock. Never
reuse the directory of a host encoder or mount it into unrelated containers.
"""
import asyncio
from contextlib import contextmanager
import errno
import fcntl
import os
from pathlib import Path
import socket
import stat
import sys

from encoder_socket import serve


@contextmanager
def exclusive_socket(path: Path):
    if not path.is_absolute() or not path.parent.is_dir():
        raise ValueError('Private absolute socket directory required')
    parent = path.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('Private IPC directory ownership/mode mismatch')
    lock = os.open(path.parent / '.encoder.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        st = os.fstat(lock)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise ValueError('Invalid private encoder lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            st = path.lstat()
        except FileNotFoundError:
            pass
        else:
            if not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.getuid():
                raise ValueError('Refusing to replace non-owned socket or other file')
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                probe.settimeout(0.2)
                try:
                    probe.connect(str(path))
                except OSError as exc:
                    if exc.errno != errno.ECONNREFUSED:
                        raise
                else:
                    raise RuntimeError('Existing encoder socket is listening')
            path.unlink()
        yield
    finally:
        os.close(lock)


def main():
    if len(sys.argv) != 2:
        raise ValueError('Expected one absolute socket path')
    for key in ('SUBWAVE_CLAP2_COMPLETE_ROOT', 'SUBWAVE_CLAP2_SNAPSHOT'):
        path = Path(os.environ[key])
        if not path.is_absolute() or not path.is_dir():
            raise ValueError('Invalid private encoder directory')
    socket_path = Path(sys.argv[1])
    with exclusive_socket(socket_path):
        asyncio.run(serve(socket_path, Path(__file__).with_name('encoder_worker.py')))


if __name__ == '__main__':
    main()
