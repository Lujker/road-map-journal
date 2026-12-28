"""Client files only. No account or running host required."""
import contextlib
import hashlib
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

    def test_browser_is_independent_reversible_and_never_grants_post(self):
        # A browser can be the first (and only) component. No real user profile.
        cli.ATLAS.rmdir()
        server = {'command': '/runtime with space/node', 'args': ['/path with space/atlas-browser.mjs', 'mcp']}
        with patch.object(cli, 'browser_server', return_value=server):
            self.assertEqual(self.call('mcp', 'browser'), {'mcpServers': {'atlas-browser': server}})
            for host, settings in cli.CLIENTS.items():
                with self.subTest(host=host):
                    path = cli.HOME / settings[0]
                    preview = self.call(host, 'browser')
                    self.assertTrue(preview['ready'])
                    self.assertEqual(preview['mode'], 'preview')
                    self.assertEqual(preview['launcher'], server)
                    self.assertFalse(path.exists())
                    backup = Path(preview['backup'])
                    self.assertFalse(backup.exists())
                    plan = self.call(host, 'browser', '--apply')
                    config = path.read_text()
                    self.assertIn('atlas-browser', config)
                    self.assertNotIn('--post', config)
                    self.assertNotIn('atlas-rmj', config)
                    if host == 'openclaw':
                        self.assertEqual(plan['tools'], ['atlas-browser__atlas_browser'])
                        self.assertEqual(json.loads(config)['mcp']['servers']['atlas-browser']['toolFilter'],
                                         {'include': ['atlas_browser']})
                    self.assertEqual(self.call(host, 'browser', '--apply')['action'], 'unchanged')
                    with patch.object(cli, 'browser_server', side_effect=AssertionError):
                        self.call(host, 'browser', '--undo', '--apply')
                    self.assertFalse(path.exists())
                    self.assertFalse(backup.exists())
                    self.assertFalse(cli.ATLAS.exists())

    def test_browser_missing_parsers_do_not_rewrite_existing_config(self):
        real_import = __import__

        def missing(name, *args, **kwargs):
            if name in ('tomllib', 'tomli', 'yaml'):
                raise ModuleNotFoundError(name, name=name)
            return real_import(name, *args, **kwargs)

        with patch.object(cli, 'browser_server', return_value=self.entry):
            for host, package in [('codex', 'tomli'), ('hermes', 'PyYAML'), ('dsh', 'PyYAML')]:
                path = cli.HOME / cli.CLIENTS[host][0]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text('# private-value\n')
                for flags in [(), ('--apply',)]:
                    with patch('builtins.__import__', side_effect=missing):
                        with self.assertRaisesRegex(SystemExit, package + '.*atlas connect mcp browser'):
                            self.call(host, 'browser', *flags)
                    self.assertEqual(path.read_text(), '# private-value\n')
                    self.assertFalse((cli.HOME / '.local/share/atlas').exists())

    def test_browser_scope_rejects_mixed_registration(self):
        for flags in [['--reader'], ['--extension', 'stock'], ['--tool', 'delete'],
                      ['--list-extensions'], ['--reader-name', 'sales']]:
            with self.assertRaises(SystemExit), patch.object(cli, 'browser_server', side_effect=AssertionError):
                self.call('openclaw', 'browser', *flags, '--apply')
        self.assertFalse((cli.HOME / '.openclaw').exists())

    def test_extension_is_local_opt_in_and_reversible(self):
        launcher = cli.HOME / '.local/bin/stock-mcp'
        launcher.parent.mkdir(parents=True)
        launcher.parent.chmod(0o700)
        launcher.parent.parent.chmod(0o700)
        launcher.write_text('#!/bin/sh\ntouch "$HOME/unexpected"\n')
        launcher.chmod(0o700)
        for host in cli.CLIENTS:
            flags = ['--extension', 'stock']
            allow = ['--tool', 'lookup'] if host == 'openclaw' else []
            path = cli.HOME / cli.CLIENTS[host][0]
            self.assertEqual(self.call(host, *flags, *allow)['mode'], 'preview')
            self.assertFalse(path.exists())
            self.call(host, *flags, *allow, '--apply')
            self.assertIn(str(launcher), path.read_text())
            self.assertEqual(self.call(host, *flags, *allow)['action'], 'unchanged')
            if host == 'openclaw':
                entry = json.loads(path.read_text())['mcp']['servers']['atlas-ext-stock']
                self.assertEqual(entry['toolFilter']['include'], ['lookup'])
                with self.assertRaises(SystemExit):
                    self.call(host, *flags, '--tool', 'write', '--apply')
            self.call(host, *flags, '--undo', '--apply')
            self.assertFalse(path.exists())
        self.assertFalse((cli.HOME / 'unexpected').exists())
        for name in ('../stock', 'atlas-rmj', 'stock', 'missing'):
            with self.assertRaises(SystemExit):
                self.call('openclaw', '--extension', name)
        linked = launcher.with_name('other-mcp')
        linked.symlink_to(launcher)
        with self.assertRaises(SystemExit):
            self.call('codex', '--extension', 'other', '--apply')
        linked.unlink()
        linked.write_bytes(launcher.read_bytes())
        linked.chmod(0o700)
        for name in ('stock', 'other'):
            self.call('codex', '--extension', name, '--apply')
        with self.assertRaises(SystemExit):
            self.call('codex', '--extension', 'stock', '--undo', '--apply')
        linked.unlink()
        for name in ('other', 'stock'):
            self.call('codex', '--extension', name, '--undo', '--apply')
        self.assertFalse((cli.HOME / cli.CLIENTS['codex'][0]).exists())
        launcher.chmod(0o777)
        with self.assertRaises(SystemExit):
            self.call('codex', '--extension', 'stock', '--apply')

    def test_list_extensions(self):
        self.assertEqual(self.call('openclaw', '--list-extensions')['extensions'], [])
        directory = cli.HOME / '.local/bin'
        directory.mkdir(parents=True, mode=0o700)
        directory.parent.chmod(0o700)
        for name in ('stock-mcp', 'atlas-rmj-mcp', 'social-hub-mcp', 'unsafe-mcp'):
            path = directory / name
            path.write_text('#!/bin/sh\ntouch "$HOME/unexpected"\n')
            path.chmod(0o777 if name == 'unsafe-mcp' else 0o700)
        (directory / 'linked-mcp').symlink_to(directory / 'stock-mcp')
        (directory / 'cycle-mcp').symlink_to('cycle-mcp')
        result = self.call('openclaw', '--list-extensions')
        self.assertEqual(result['extensions'], ['stock'])
        self.assertIn('--tool TOOL', result['next'])
        self.assertFalse((cli.HOME / 'unexpected').exists())
        self.assertFalse((cli.HOME / '.openclaw').exists())
        with self.assertRaises(SystemExit):
            self.call('codex', '--list-extensions', '--apply')

    def test_claude_keeps_live_state_and_no_second_copy_of_user_settings(self):
        path = cli.HOME / '.claude.json'
        path.write_text('{"apiKey":"private-value","mcpServers":{"other":{"command":"keep"}}}')
        path.chmod(0o600)
        preview = self.call('claude')
        backup = Path(preview['backup'])
        self.assertFalse(backup.exists())
        self.call('claude', '--apply')
        self.assertNotIn('private-value', backup.read_text())
        data = json.loads(path.read_text())
        self.assertEqual(data['mcpServers']['atlas-rmj'], self.entry)
        data['theme'] = 'light'
        path.write_text(json.dumps(data))
        self.assertEqual(self.call('claude', '--apply')['action'], 'unchanged')
        self.call('claude', '--reader', '--apply')
        self.call('claude', '--undo', '--apply')
        updated = json.loads(path.read_text())
        self.assertEqual(updated['theme'], 'light')
        self.assertEqual(set(updated['mcpServers']), {'other', 'atlas-reader'})
        updated['mcpServers']['atlas-reader']['command'] = 'edited'
        changed = json.dumps(updated)
        path.write_text(changed)
        with self.assertRaises(SystemExit):
            self.call('claude', '--reader', '--undo', '--apply')
        self.assertEqual(path.read_text(), changed)

    def test_generic_mcp_is_configuration_only(self):
        self.assertEqual(self.call('mcp')['mcpServers'], {'atlas-rmj': self.entry})
        self.assertEqual(self.call('mcp', '--reader', '--reader-name', 'ops')['mcpServers'],
                         {'atlas-reader-ops': self.entry})
        for flag in ('--apply', '--undo', '--list-extensions'):
            with self.assertRaises(SystemExit):
                self.call('mcp', flag)
        self.assertEqual(list(cli.ATLAS.iterdir()), [])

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
                if host != 'openclaw':
                    self.assertIn('insertion', json.loads(backup.read_text()))
                    self.assertNotIn('private-value', backup.read_text())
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
        for host in set(cli.CLIENTS) - {'claude'}:  # Entry-scoped undo tested separately.
            with self.subTest(host=host):
                path = cli.HOME / cli.CLIENTS[host][0]
                self.call(host, '--apply')
                initial = path.read_bytes()
                self.call(host, '--reader', '--apply')
                default = path.read_bytes()
                named = ('--reader', '--reader-name', 'sales')
                self.assertEqual(self.call(host, *named, '--apply')['server'], 'atlas-reader-sales')
                with self.assertRaises(SystemExit):
                    self.call(host, '--reader', '--undo', '--apply')
                self.call(host, *named, '--undo', '--apply')
                self.assertEqual(path.read_bytes(), default)
                with self.assertRaises(SystemExit):
                    self.call(host, '--undo', '--apply')
                self.call(host, '--reader', '--undo', '--apply')
                self.assertEqual(path.read_bytes(), initial)
                self.call(host, '--undo', '--apply')
                self.assertFalse(path.exists())

    def test_named_reader_first_does_not_block_shorter_names(self):
        for host in cli.CLIENTS:
            with self.subTest(host=host):
                for suffix in ('sales-west', 'sales', ''):
                    flags = ['--reader-name', suffix] if suffix else []
                    self.assertEqual(self.call(host, '--reader', *flags, '--apply')['action'], 'add')
        with self.assertRaises(SystemExit):
            cli.edit('dsh', '- insert: [{id: mcp-atlas-reader}]', 'atlas-reader', self.entry)

    def test_openclaw_restricted_tools_and_undo(self):
        path = cli.HOME / cli.CLIENTS['openclaw'][0]
        path.parent.mkdir(mode=0o700)
        initial = '{"tools":{"allow":["read","atlas-reader__search"],"deny":["exec"]}}'
        path.write_text(initial)
        path.chmod(0o600)
        for flags, names in [(['--reader'], ['search','describe','call']), ([], ['card','assignment'])]:
            preview = self.call('openclaw', *flags)
            self.assertEqual(preview['tools'], [preview['server'] + '__' + n for n in names])
            self.assertEqual(path.read_text(), initial)
            self.call('openclaw', *flags, '--apply')
            doc = json.loads(path.read_text())
            entry = doc['mcp']['servers'][preview['server']]
            self.assertEqual(entry['toolFilter'], {'include': names})
            self.assertEqual(doc['tools']['deny'], ['exec'])
            self.assertEqual(doc['tools']['allow'], list(dict.fromkeys(
                ['read','atlas-reader__search', *preview['tools']])))
            self.call('openclaw', *flags, '--undo', '--apply')
            self.assertEqual(path.read_text(), initial)
        self.assertNotIn('tools', json.loads(cli.edit('openclaw', '{}', 'atlas-reader', self.entry)))

    def test_changed_launcher_is_never_reported_unchanged(self):
        for host in cli.CLIENTS:
            with self.subTest(host=host):
                self.entry['command'] = '/original'
                self.call(host, '--apply')
                self.entry['command'] = '/replacement'
                with self.assertRaisesRegex(SystemExit, 'differs'):
                    self.call(host, '--apply')
                self.call(host, '--undo', '--apply')

    def test_undo_record_restores_exact_unicode_and_refuses_damage(self):
        before = '# ключи\r\n' + '# protected\n' * 20000
        after = before + 'new = true\n'
        record = cli.undo_record(before, after, 0o600)
        self.assertLess(len(json.dumps(record)), 256)
        self.assertEqual(cli.original_text(after, record), before)
        record['insertion'][0] = 0
        with self.assertRaisesRegex(SystemExit, 'undo record'):
            cli.original_text(after, record)
        old = dict(before=before, after=hashlib.sha256(after.encode()).hexdigest())
        self.assertEqual(cli.original_text(after, old), before)

    def test_existing_openclaw_server_without_grants_is_not_reported_ready(self):
        path = cli.HOME / cli.CLIENTS['openclaw'][0]
        path.parent.mkdir(mode=0o700)
        original = '{"tools":{"allow":["read"]}}'
        path.write_text(json.dumps({'tools': {'allow': ['read']}, 'mcp': {'servers': {'atlas-reader': self.entry}}}))
        path.chmod(0o600)
        backup = cli.ATLAS / 'openclaw.bak-atlas-reader'
        backup.write_text(json.dumps(dict(before=original, mode=0o600,
                                          after=hashlib.sha256(path.read_bytes()).hexdigest())))
        backup.chmod(0o600)
        with self.assertRaisesRegex(SystemExit, 'tools.allow'):
            self.call('openclaw', '--reader', '--apply')
        self.call('openclaw', '--reader', '--undo', '--apply')
        self.assertEqual(path.read_text(), original)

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
