"""Client files only. No account or running host required."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('connect', Path(__file__).parents[1] / 'atlas-connect.py')
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class Connect(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        cli.HOME = Path(tmp.name)
        cli.ATLAS = cli.HOME / 'atlas'
        cli.ATLAS.mkdir(mode=0o700)
        self.entry = {'command': '/path with space/server', 'args': ['--reader'], 'env': {'FILE': '/path/key'}}

    def call(self, *args):
        buf = io.StringIO()
        with patch.dict(os.environ, {}, clear=True), patch('sys.argv', ['connect', *args]), \
                patch.object(cli, 'server', return_value=self.entry), contextlib.redirect_stdout(buf):
            cli.main()
        self.assertNotIn('private-value', buf.getvalue())
        return json.loads(buf.getvalue())

    def test_clients(self):
        for host, settings in [
            ('codex', '# keep\n[features]\nname = "private-value"\n'),
            ('openclaw', '{"mcp":{"servers":{"keep":{"command":"private-value"}}}}'),
            ('hermes', '# keep\nmcp_servers:\n  keep:\n    command: private-value\nother: true\n'),
            ('hermes', 'mcp_servers: {}\nother: private-value\n'),
            ('dsh', '- insert: [{id: private-value}]\n'),
        ]:
            with self.subTest(host=host):
                path = cli.HOME / cli.CLIENTS[host][0]
                path.parent.mkdir(mode=0o700, exist_ok=True)
                path.write_text(settings)
                path.chmod(0o600)
                backup = Path(self.call(host, '--reader')['backup'])
                self.assertFalse(backup.exists())
                self.assertEqual(path.read_text(), settings)
                self.assertEqual(self.call(host, '--reader', '--apply')['action'], 'add')
                self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
                changed = path.read_text()
                self.assertIn('private-value', changed)
                self.assertIn('atlas-reader', changed)
                self.assertEqual(self.call(host, '--reader', '--apply')['action'], 'unchanged')
                path.write_text(changed + ' ')
                with self.assertRaises(SystemExit):
                    self.call(host, '--reader', '--undo', '--apply')
                self.assertEqual(path.read_text(), changed + ' ')
                path.write_text(changed)
                self.call(host, '--reader', '--undo', '--apply')
                self.assertEqual(path.read_text(), settings)
                self.assertFalse(backup.exists())

    def test_stacked_registrations_undo_in_reverse_with_no_initial_configuration(self):
        for host in cli.CLIENTS:
            with self.subTest(host=host):
                path = cli.HOME / cli.CLIENTS[host][0]
                self.call(host, '--apply')
                initial = path.read_bytes()
                self.call(host, '--reader', '--apply')
                with self.assertRaises(SystemExit):
                    self.call(host, '--undo', '--apply')
                self.call(host, '--reader', '--undo', '--apply')
                self.assertEqual(path.read_bytes(), initial)
                self.call(host, '--undo', '--apply')
                self.assertFalse(path.exists())

    def test_unmanaged_and_missing(self):
        path = cli.HOME / cli.CLIENTS['openclaw'][0]
        self.call('openclaw', '--apply')
        self.call('openclaw', '--undo', '--apply')
        self.assertFalse(path.exists())
        for contents in ['{"mcp":{"servers":{"atlas-rmj":{}}}}', '{"a":1,"a":2}']:
            path.write_text(contents)
            with self.assertRaises(SystemExit):
                self.call('openclaw', '--apply')
            self.assertEqual(path.read_text(), contents)
        path.unlink()
        path.symlink_to(cli.HOME / 'other')
        with self.assertRaises(SystemExit):
            self.call('openclaw', '--apply')
        self.assertFalse(path.exists())


if __name__ == '__main__':
    unittest.main()
