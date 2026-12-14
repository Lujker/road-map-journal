import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from file_lock import lock_exclusive


class FileLockTest(unittest.TestCase):
    def test_nonblocking_lock_is_exclusive_across_processes(self):
        script = '''import sys
from file_lock import lock_exclusive
with open(sys.argv[1], 'a') as lock:
    try:
        lock_exclusive(lock, blocking=False)
    except BlockingIOError:
        sys.exit(7)
'''
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'lock')
            with open(path, 'a') as lock:
                lock_exclusive(lock)
                result = subprocess.run([sys.executable, '-c', script, path], cwd=Path(__file__).parent)
                self.assertEqual(result.returncode, 7)
            result = subprocess.run([sys.executable, '-c', script, path], cwd=Path(__file__).parent)
            self.assertEqual(result.returncode, 0)
