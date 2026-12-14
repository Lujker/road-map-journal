"""Exclusive file locks released when the file is closed."""
import os

if os.name == 'nt':
    import errno
    import msvcrt
    import time
else:
    import fcntl


def lock_exclusive(file, blocking=True):
    if os.name != 'nt':
        fcntl.flock(file, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        return
    while True:
        try:
            file.seek(0)
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            return
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            if not blocking:
                raise BlockingIOError(*exc.args) from exc
            time.sleep(.1)
