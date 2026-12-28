"""Client files only. No account or running host required."""
import contextlib
import hashlib
import importlib.util
import io
from itertools import permutations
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
        linked.unlink()  # Selective undo must not execute or rediscover the other server.
        self.call('codex', '--extension', 'stock', '--undo', '--apply')
        self.assertIn('atlas-ext-other', (cli.HOME / cli.CLIENTS['codex'][0]).read_text())
        self.call('codex', '--extension', 'other', '--undo', '--apply')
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

    def test_selective_undo_preserves_private_original_and_other_servers(self):
        for host, settings in [
            ('codex', '# private-value\r\n[mcp_servers.keep]\ncommand="кафе"'),
            ('hermes', '# private-value\nmcp_servers: {keep: {command: "кафе"}}\n'),
            ('hermes', 'mcp_servers:\n  keep: {command: private-value}\n'),
            ('dsh', '- insert: [{id: private-value}]\n'),
            ('openclaw', ' { "mcp" : { "servers" : {"keep":{"command":"private-value"}}},\n'
                         '   "tools":{"allow":["read","atlas-reader__search"],"deny":["exec"]} }\r\n'),
            ('openclaw', '{"other":"private-value", "tools": {"allow":["read"]}}'),
            ('openclaw', '{"value":"private-value", "mcp": {"default":true}}'),
        ]:
            with self.subTest(host=host, shape=len(settings)), patch.object(cli, 'browser_server', return_value=self.entry):
                path = cli.HOME / cli.CLIENTS[host][0]
                path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                path.write_bytes(settings.encode())
                path.chmod(0o640)
                receipt = Path(self.call(host, '--apply')['backup'])
                self.assertNotIn('private-value', receipt.read_text())
                self.assertNotIn('/path/key', receipt.read_text())
                self.assertEqual(self.call(host, 'browser', '--apply')['backup'], str(receipt))
                self.call(host, '--reader', '--apply')
                current = path.read_bytes()
                records = receipt.read_bytes()
                self.assertEqual(self.call(host, '--undo')['action'], 'undo')
                self.assertEqual(self.call(host, 'browser', '--apply')['action'], 'unchanged')
                self.assertEqual(path.read_bytes(), current)
                self.assertEqual(receipt.read_bytes(), records)
                self.call(host, '--undo', '--apply')
                remaining = path.read_text()
                self.assertNotIn('atlas-rmj', remaining)
                self.assertIn('atlas-browser', remaining)
                self.assertIn('atlas-reader', remaining)
                if host == 'openclaw' and '"tools"' in remaining:
                    allow = json.loads(remaining)['tools']['allow']
                    self.assertIn('atlas-browser__atlas_browser', allow)
                    self.assertIn('read', allow)
                    self.assertEqual(allow.count('atlas-reader__search'), 1)
                self.call(host, 'browser', '--undo', '--apply')
                self.assertEqual(self.call(host, '--reader')['action'], 'unchanged')
                self.call(host, '--reader', '--undo', '--apply')
                self.assertEqual(path.read_bytes(), settings.encode())
                self.assertEqual(path.stat().st_mode & 0o777, 0o640)
                self.assertFalse(receipt.exists())
                path.unlink()

    def test_preview_identifies_one_server_and_outputs_only_a_safe_command(self):
        browser = {'command': '/runtime/node', 'args': ['/atlas-browser.mjs', 'mcp']}
        for args in [('openclaw', '--reader', '--reader-name', 'ops'), ('codex',), ('hermes', 'browser')]:
            with self.subTest(host=args[0]), patch.object(cli, 'browser_server', return_value=browser):
                def tty(*flags):
                    stream = io.StringIO()
                    with contextlib.redirect_stdout(stream), patch.object(stream, 'isatty', return_value=True), \
                            patch('sys.argv', ['connect', *args, *flags]), patch.dict(os.environ, {}, clear=True), \
                            patch.object(cli, 'server', return_value=self.entry):
                        cli.main()
                    self.assertNotIn('/path/key', stream.getvalue())
                    return stream.getvalue()
                command = './atlas connect ' + ' '.join(args)
                self.assertIn(command + ' --apply', tty())
                self.assertEqual(json.loads(tty('--json'))['mode'], 'preview')
                self.assertFalse((cli.HOME / cli.CLIENTS[args[0]][0]).exists())
                self.assertIn(command + ' --undo', tty('--apply'))
                self.assertIn('уже настроено', tty())
                self.assertIn(command + ' --undo --apply', tty('--undo'))
                self.assertIn('удалено', tty('--undo', '--apply'))

    def test_interrupted_first_write_is_recoverable_without_storing_credentials(self):
        path = cli.HOME / cli.CLIENTS['openclaw'][0]
        path.parent.mkdir(mode=0o700)
        profile = '{"tools":{"allow":["read"]},"token":"private-value","mcp":{"servers":{}}}'
        path.write_text(profile)
        backup = Path(self.call('openclaw')['backup'])
        with patch.object(cli, 'replace', side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.call('openclaw', '--apply')
        self.assertNotIn('private-value', backup.read_text())
        self.assertNotIn('/path/key', backup.read_text())
        self.assertEqual(path.read_text(), profile)
        path.write_text(profile + ' ')
        with self.assertRaises(SystemExit):
            self.call('openclaw', '--apply')
        self.assertEqual(path.read_text(), profile + ' ')
        path.write_text(profile)
        self.assertEqual(self.call('openclaw', '--apply')['action'], 'add')
        self.call('openclaw', '--undo', '--apply')
        self.assertFalse(backup.exists())
        self.assertEqual(path.read_text(), profile)

    def test_legacy_undo_stays_private_and_never_adopts_an_unmanaged_server(self):
        path = cli.HOME / cli.CLIENTS['openclaw'][0]
        path.parent.mkdir(mode=0o700)
        profile = '{"token":"private-value"}'
        formatted = json.dumps(json.loads(cli.edit('openclaw', profile, 'atlas-reader', self.entry)),
                               ensure_ascii=False, indent=2) + '\n'
        path.write_text(formatted)
        backup = cli.ATLAS / 'openclaw.bak-atlas-reader'
        backup.write_text(json.dumps(dict(mode=0o600, before=profile, after=cli.digest(formatted))))
        backup.chmod(0o600)
        prior = backup.read_bytes()
        self.assertEqual(self.call('openclaw', '--reader', '--apply')['action'], 'unchanged')
        self.assertEqual(prior, backup.read_bytes())
        self.call('openclaw', '--reader', '--undo', '--apply')
        self.assertEqual(path.read_text(), profile)
        self.assertFalse(backup.exists())
        self.assertFalse((cli.HOME / '.local/share/atlas/connections').exists())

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
                self.assertIn('insertion', json.loads(backup.read_text())['entries']['atlas-reader'])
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

    def test_all_removal_orders_with_no_initial_configuration(self):
        requests = {'atlas-rmj': (), 'atlas-reader': ('--reader',),
                    'atlas-reader-sales': ('--reader', '--reader-name', 'sales')}
        for host in cli.CLIENTS:
            path = cli.HOME / cli.CLIENTS[host][0]
            for order in permutations(requests):
                with self.subTest(host=host, order=order):
                    states = {}
                    for key, flags in requests.items():
                        plan = self.call(host, *flags, '--apply')
                        self.assertEqual(plan['server'], key)
                        states[key] = path.read_bytes()
                    left = list(requests)
                    for key in order:
                        self.call(host, *requests[key], '--undo', '--apply')
                        left.remove(key)
                        if left and left == list(requests)[:len(left)]:
                            self.assertEqual(path.read_bytes(), states[left[-1]])
                        for later in left:
                            self.assertEqual(self.call(host, *requests[later])['action'], 'unchanged')
                    self.assertFalse(path.exists())
                    self.assertFalse(Path(plan['backup']).exists())

    def test_recover_after_config_swap_before_receipt_commit(self):
        for host in cli.CLIENTS:
            path = cli.HOME / cli.CLIENTS[host][0]
            with self.subTest(host=host):
                receipt = Path(self.call(host, '--apply')['backup'])
                initial = path.read_bytes()
                original = cli.replace

                def interrupted(target, *args):
                    if target == receipt:
                        raise OSError('fixture stopped after client file was saved')
                    return original(target, *args)

                for flags in [('--reader',), ('--reader', '--undo'), ('--undo',)]:
                    with self.assertRaises(OSError), patch.object(cli, 'replace', side_effect=interrupted):
                        self.call(host, *flags, '--apply')
                    pending = receipt.read_bytes()
                    self.call(host, *flags)
                    self.assertEqual(receipt.read_bytes(), pending)
                    self.call(host, *flags, '--apply')
                    if '--undo' in flags and '--reader' in flags:
                        self.assertEqual(path.read_bytes(), initial)
                self.assertFalse(receipt.exists())
                self.assertFalse(path.exists())

    def test_failure_writing_configuration_reverts_receipt_and_does_not_save_profile(self):
        path = cli.HOME / cli.CLIENTS['codex'][0]
        path.parent.mkdir(mode=0o700)
        path.write_text('# private-value\n')
        receipt = Path(self.call('codex', '--apply')['backup'])
        unchanged = path.read_bytes(), receipt.read_bytes()
        original = cli.write

        def fail(target, *args):
            if target == path:
                raise OSError('fixture cannot save profile')
            return original(target, *args)

        with patch.object(cli, 'write', side_effect=fail), self.assertRaises(OSError):
            self.call('codex', '--reader', '--apply')
        self.assertEqual(unchanged, (path.read_bytes(), receipt.read_bytes()))
        self.assertNotIn('private-value', receipt.read_text())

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
