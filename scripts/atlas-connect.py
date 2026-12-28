"""Register one prepared stdio server in a default, owner-local client profile."""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import stat
import sys
import subprocess
import tempfile

HOME = Path.home()
ATLAS = HOME / '.config/road-map-journal/atlas'
CLIENTS = {
    'openclaw': ('.openclaw/openclaw.json', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH'),
    'codex': ('.codex/config.toml', 'CODEX_HOME'),
    'hermes': ('.hermes/config.yaml', 'HERMES_HOME'),
    'dsh': ('.dsh/cordis.patch.yml', 'DSH_HOME'),
    'claude': ('.claude.json', 'CLAUDE_CONFIG_DIR'),
}
OPENCLAW_TOOLS = {'atlas-reader': ['search', 'describe', 'call'], 'atlas-rmj': ['card', 'assignment'],
                  'atlas-browser': ['atlas_browser']}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def server(reader, reader_name=None):
    check = subprocess.run(['node', str(Path(__file__).with_name('setup-atlas.mjs')), '--doctor'],
                           capture_output=True, timeout=30)
    report = json.loads(check.stdout) if check.returncode == 0 else {}
    profile = 'reader-' + reader_name if reader_name else 'reader'
    require(profile in report.get('readers', []) if reader else report.get('mcp'),
            'Проверьте ./atlas doctor и настройку чтения чата.' if reader else
            'Проверьте ./atlas doctor. Для доски нужны ./atlas tools и ./atlas mcp --root ПУТЬ. '
            'Для браузера используйте ./atlas connect ИМЯ browser.')
    if reader:
        return json.loads((ATLAS / ('hub-' + profile + '.json')).read_bytes())
    return {'command': str(HOME / '.local/bin/atlas-rmj-mcp')}


def browser_server(host, apply):
    node = shutil.which('node')
    require(node, 'Для браузера нужен Node.js 24 или новее.')
    script = Path(__file__).resolve().with_name('atlas-browser.mjs')
    command = [str(Path(node).resolve()), str(script)]
    check = subprocess.run([*command, 'doctor', '--mcp'], capture_output=True, timeout=30)
    status = json.loads(check.stdout)
    if check.returncode or not status.get('ready') or not status.get('mcpReady'):
        hint = status.get('hint', 'Проверьте ./atlas browser doctor --mcp')
        next_step = ('./atlas browser install --mcp' if status.get('reason') in ('install_required', 'sdk_required')
                     else './atlas browser doctor --mcp')
        require(not apply and host != 'mcp', hint)
        if sys.stdout.isatty():
            print('Браузер · подключение пока недоступно')
            print(hint)
            if next_step not in hint:
                print(next_step)
            return None
        print(json.dumps(dict(mode='preview', ready=False, host=host, server='atlas-browser',
                              reason=status.get('reason'), hint=hint, next=next_step), ensure_ascii=False))
        return None
    return {'command': command[0], 'args': [command[1], 'mcp']}


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'Duplicate configuration key.')
    return result


def extension_server(name):
    require(ATLAS.is_dir() and ATLAS.stat().st_uid == os.getuid() and not ATLAS.stat().st_mode & 0o077,
            'Prepare a private Atlas profile first.')
    # A launcher owns its arguments and credentials. Registration never executes it.
    path = HOME / '.local/bin' / (name + '-mcp')
    require(path.resolve() == path and path.is_file() and os.access(path, os.X_OK),
            'Prepare an executable ~/.local/bin/NAME-mcp first.')
    for item in (path, path.parent, path.parent.parent):
        info = item.stat()
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022,
                'Check launcher ownership and write permissions.')
    return {'command': str(path)}


def edit(host, text, name, entry, tools=None):
    try:
        return render_config(host, text, name, entry, tools)
    except ModuleNotFoundError as e:
        if e.name not in ('yaml', 'tomli'):
            raise
        need = 'PyYAML' if e.name == 'yaml' else 'Python 3.11+ или tomli для Python 3.10'
        hint = ' Готовая настройка без записи — ./atlas connect mcp browser' if name == 'atlas-browser' else ''
        raise SystemExit('Для проверки существующих настроек нужен ' + need + '. Файл не изменён.' + hint)


def render_config(host, text, name, entry, tools=None):
    # Parse before and after the edit. Preserve TOML and YAML comments verbatim.
    if host == 'openclaw':
        doc = json.loads(text or '{}', object_pairs_hook=unique)
        require(not any(k in text for k in ('"$include"', '"__proto__"')), 'Review included settings manually.')
        servers = doc.setdefault('mcp', {}).setdefault('servers', {})
        require(name not in servers, 'Server name already configured.')
        names = tools or OPENCLAW_TOOLS[name]
        servers[name] = dict(entry, toolFilter={'include': names})
        allowed = doc.get('tools', {}).get('allow', [])
        require(isinstance(allowed, list), 'Check OpenClaw tools.allow.')
        if allowed:
            for tool in names:
                full = name + '__' + tool
                if full not in allowed:
                    allowed.append(full)
        return json.dumps(doc, ensure_ascii=False, indent=2) + '\n'
    prefix = text + ('\n' if text and not text.endswith('\n') else '')
    if host == 'codex':
        try:
            import tomllib
        except ImportError:
            if not text:
                tomllib = None
            else:
                import tomli as tomllib
        before = tomllib.loads(text) if text else {}
        servers = before.setdefault('mcp_servers', {})
        require(name not in servers, 'Server name already configured.')
        servers[name] = entry
        result = prefix + f'\n[mcp_servers.{name}]\n'
        for key, value in entry.items():
            if key == 'env':
                result += ''.join(f'env.{k} = {json.dumps(v, ensure_ascii=False)}\n' for k, v in value.items())
            else:
                result += f'{key} = {json.dumps(value, ensure_ascii=False)}\n'
        require(not tomllib or tomllib.loads(result) == before, 'Cannot preserve TOML settings.')
        return result

    if host == 'dsh':
        config = dict(serverName=name, transport='stdio', args=[], env={'HOME': str(HOME)})
        config.update(entry)
        patch = {'insert': [{'id': 'mcp-' + name, 'name': '@deepseek-ai/dsh-mcp-client', 'config': config}]}
        addition = '- ' + json.dumps(patch, ensure_ascii=False) + '\n'
    else:
        addition = 'mcp_servers:\n  ' + name + ': ' + json.dumps(entry, ensure_ascii=False) + '\n'
    if not text:
        return addition

    import yaml

    class StrictLoader(yaml.SafeLoader):
        def construct_mapping(self, node, deep=False):
            return unique(self.construct_pairs(node, deep=True))

    def load(value):
        return yaml.load(value, Loader=StrictLoader)

    doc = load(text)
    if host == 'dsh':
        items = [] if doc is None else doc
        duplicate = any(isinstance(t, yaml.tokens.ScalarToken) and t.value in (name, 'mcp-' + name)
                        for t in yaml.scan(text, Loader=StrictLoader))
        require(isinstance(items, list) and not duplicate, 'Check existing DSH patches.')
        result = prefix + addition
        expected = items + [patch]
    else:
        expected = {} if doc is None else doc
        if 'mcp_servers' in expected:
            servers = expected['mcp_servers']
            require(isinstance(servers, dict) and name not in servers, 'Check existing Hermes servers.')
            node = next(v for k, v in yaml.compose(text, Loader=StrictLoader).value if k.value == 'mcp_servers')
            block = yaml.safe_dump({name: entry}, default_flow_style=True, width=100000).strip()
            if node.flow_style:
                i = node.end_mark.index - 1
                result = text[:i] + (', ' if servers else '') + block[1:-1] + text[i:]
            else:
                i = node.start_mark.index
                result = text[:i] + block[1:-1] + '\n' + ' ' * node.start_mark.column + text[i:]
        else:
            result = prefix + addition
        expected.setdefault('mcp_servers', {})[name] = entry
    require(load(result) == expected, 'Cannot preserve YAML settings.')
    return result


def claude_change(text, name, entry, saved, undo):
    # Claude rewrites unrelated state on launch. Track only our entry, never back up
    # credentials or restore an older copy of the user's mutable session file.
    doc = json.loads(text if text is not None else '{}', object_pairs_hook=unique)
    require(isinstance(doc, dict), 'Check Claude Code settings.')
    had_servers = 'mcpServers' in doc
    servers = doc.setdefault('mcpServers', {})
    require(isinstance(servers, dict), 'Check Claude Code mcpServers.')

    def fingerprint(value):
        return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()

    if saved is not None:
        require(name in servers and fingerprint(servers[name]) == saved['entry'],
                'Claude Code registration changed. Review it manually.')
        if not undo:
            require(servers[name] == entry, 'Registration differs. Undo it before reconnecting.')
            return text, saved
        del servers[name]
        if not servers and not saved['had_servers']:
            del doc['mcpServers']
        if not doc and saved['created']:
            return None, saved
    else:
        require(not undo, 'No managed registration to undo.')
        require(name not in servers, 'Server name already configured.')
        saved = dict(created=text is None, had_servers=had_servers, entry=fingerprint(entry))
        servers[name] = entry
    return json.dumps(doc, ensure_ascii=False, indent=2, allow_nan=False) + '\n', saved


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def undo_record(before, after, mode):
    # TOML and YAML usually only need a single insertion. Do not copy the
    # client's other servers or credentials when we can reconstruct exact bytes.
    record = dict(mode=mode, after=digest(after))
    if before is not None and len(after) > len(before):
        start = len(os.path.commonprefix([before, after]))
        end = start + len(after) - len(before)
        if after[end:] == before[start:]:
            return dict(record, insertion=[start, end], original=digest(before))
    return dict(record, before=before)


def original_text(text, record):
    require(text is not None and digest(text) == record['after'],
            'Client changed since registration. Review the backup or undo later changes first.')
    if 'insertion' not in record:
        return record['before']  # Also reads full backups from earlier versions.
    start, end = record['insertion']
    original = text[:start] + text[end:]
    require(0 <= start < end <= len(text) and digest(original) == record['original'],
            'Invalid client undo record. Review the configuration manually.')
    return original


def read(path):
    require(path.resolve() == path, 'Refusing redirected configuration paths.')
    if not path.exists():
        return None
    s = path.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_nlink == 1 and not s.st_mode & 0o022,
            'Check file ownership and write permissions.')
    return path.read_bytes().decode('utf-8')


def write(path, previous, content, mode):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        stage = Path(tmp.name)
    try:
        stage.write_bytes(content.encode())
        stage.chmod(mode)
        require(read(path) == previous, 'Configuration changed during setup.')
        if previous is None:
            os.link(stage, path)
        else:
            os.replace(stage, path)
    finally:
        stage.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(prog='./atlas connect', allow_abbrev=False)
    parser.add_argument('host', choices=[*CLIENTS, 'mcp'])
    parser.add_argument('scope', nargs='?', choices=['browser'])
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument('--reader', action='store_true')
    selection.add_argument('--list-extensions', action='store_true')
    selection.add_argument('--extension', metavar='NAME', help='Use your trusted ~/.local/bin/NAME-mcp launcher')
    parser.add_argument('--reader-name', help='Select a prepared chat reader with --reader')
    parser.add_argument('--tool', action='append', default=[], help='Allowed OpenClaw tool name (repeatable)')
    for flag in ['undo', 'apply']:
        parser.add_argument('--' + flag, action='store_true')
    args = parser.parse_args()
    if args.scope:
        require(not (args.reader or args.reader_name is not None or args.extension is not None or args.list_extensions or args.tool),
                'Use browser separately from the reader and extensions.')
    if args.host == 'mcp':
        require(not (args.undo or args.apply or args.list_extensions), 'Generic MCP prints a snippet only.')
    if args.reader_name is not None:
        require(args.reader and re.fullmatch(r'[a-z][a-z0-9-]{0,23}', args.reader_name),
                'Use --reader-name NAME with --reader and a valid profile name.')
    if args.list_extensions:
        require(not (args.tool or args.undo or args.apply), 'List extensions without other flags.')
        directory = HOME / '.local/bin'
        names = []
        if directory.is_dir() and directory.resolve() == directory:
            for path in directory.iterdir():
                name = path.name.removesuffix('-mcp')
                if (path.is_symlink() or not path.name.endswith('-mcp') or not re.fullmatch(r'[a-z][a-z0-9-]{0,39}', name)
                        or name.startswith(('atlas-', 'social-', 'rmj-')) or name in ('atlas', 'social', 'rmj')):
                    continue
                try:
                    extension_server(name)
                except (SystemExit, OSError):
                    continue
                names.append(name)
        suffix = ' --tool TOOL' if args.host == 'openclaw' else ''
        print(json.dumps({'extensions': sorted(names), 'next': './atlas connect ' + args.host + ' --extension NAME' + suffix}))
        return
    name = 'atlas-browser' if args.scope else 'atlas-reader' if args.reader else 'atlas-rmj'
    if args.reader_name:
        name += '-' + args.reader_name
    require(not args.tool or (args.host == 'openclaw' and args.extension and not args.undo),
            '--tool applies only when connecting an OpenClaw extension.')
    if args.extension is not None:
        require(re.fullmatch(r'[a-z][a-z0-9-]{0,39}', args.extension) and not args.extension.startswith('atlas-'),
                'Use a short lowercase extension name outside the atlas- namespace.')
        name = 'atlas-ext-' + args.extension
        if args.host == 'openclaw' and not args.undo:
            require(args.tool and len(set(args.tool)) == len(args.tool) and
                    all(re.fullmatch(r'[A-Za-z0-9_-]{1,64}', t) for t in args.tool),
                    'List each permitted OpenClaw tool once with --tool NAME.')
    tools = args.tool or OPENCLAW_TOOLS.get('atlas-reader' if args.reader else name)
    if args.host != 'mcp':
        file, *overrides = CLIENTS[args.host]
        path = HOME / file
        for key in overrides:
            expected = path if key.endswith('_PATH') else path.parent
            require(not os.environ.get(key) or (args.host != 'claude' and Path(os.environ[key]) == expected),
                    'Custom profile. Print the configuration with ./atlas connect mcp' + (' browser' if args.scope else ''))
    if not args.undo:
        if args.scope:
            entry = browser_server(args.host, args.apply)
            if entry is None:
                return
        else:
            entry = extension_server(args.extension) if args.extension else server(args.reader, args.reader_name)
    if args.host == 'mcp':
        print(json.dumps({'mcpServers': {name: entry}}, ensure_ascii=False, indent=2))
        return
    filename = args.host + '.bak-' + name
    backup = ATLAS / filename
    if args.scope:
        backup = HOME / '.local/share/atlas/browser' / filename
    if name == 'atlas-rmj':
        # No dummy Atlas profile for a standalone board server. A later role
        # must continue to recognise the same undo record.
        local = HOME / '.local/share/atlas-rmj-mcp' / filename
        if not ATLAS.exists() or local.exists():
            require(not backup.exists(), 'Review duplicate client undo records.')
            backup = local
    if path.parent.exists():
        parent = path.parent.stat()
        require(parent.st_uid == os.getuid() and not parent.st_mode & 0o022, 'Expected a private client directory.')
    text = read(path)
    saved = read(backup)
    require(saved is not None or not args.undo, 'No managed registration to undo.')
    if saved is not None:
        require(not backup.stat().st_mode & 0o077, 'Check backup permissions.')
    record = json.loads(saved) if saved is not None else None
    action = 'undo' if args.undo else 'unchanged' if saved is not None else 'add'
    mode = stat.S_IMODE(path.stat().st_mode) if text is not None else None
    if args.host == 'claude':
        result, record = claude_change(text, name, None if args.undo else entry, record, args.undo)
        mode = 0o600 if mode is None else mode & 0o600
    elif saved is not None:
        result, mode = original_text(text, record), record['mode']
    else:
        result = edit(args.host, text or '', name, entry, tools)
        record = undo_record(text, result, mode)
        mode = 0o600
    if args.apply and action == 'undo':
        if result is None:
            require(read(path) == text, 'Client changed during undo.')
            path.unlink()
        else:
            write(path, text, result, mode)
        backup.unlink()
    elif args.apply and action == 'add':
        write(backup, None, json.dumps(record), 0o600)
        try:
            write(path, text, result, mode)
        except BaseException:
            if read(path) == text:
                backup.unlink()
            raise
    output = dict(mode='applied' if args.apply else 'preview', action=action, host=args.host,
                  config=str(path), backup=str(backup), server=name)
    if args.scope and not args.undo:
        output.update(ready=True, tool='atlas_browser', launcher=entry,
                      next='Restart the client and try atlas_browser.' if args.apply else
                           './atlas connect ' + args.host + ' browser --apply')
    if args.host == 'claude':
        output['scope'] = 'user'
    if args.extension and not args.undo:
        output['launcher'] = str(HOME / '.local/bin' / (args.extension + '-mcp'))
        output['scope'] = 'selected tools' if tools else 'all tools exposed by launcher'
    if args.host == 'openclaw' and not args.undo:
        output['tools'] = [name + '__' + tool for tool in tools]
        if action == 'unchanged':
            allowed = json.loads(text).get('tools', {}).get('allow', [])
            require(not allowed or set(output['tools']).issubset(allowed),
                    'Old OpenClaw registration lacks tool grants. Review tools.allow or undo and reconnect.')
    if action == 'unchanged' and args.host != 'claude':
        require(edit(args.host, result or '', name, entry, tools) == text,
                'Registration differs. Undo it before reconnecting or changing tools.')
    if args.scope and sys.stdout.isatty():
        command = './atlas connect ' + args.host + ' browser'
        print('Atlas · браузер для ' + args.host)
        print('Файл подключения — ~/' + CLIENTS[args.host][0])
        if not args.apply and action != 'unchanged':
            print('Предпросмотр. Файлы не изменены.')
            print(('Удалить подключение — ' + command + ' --undo' if args.undo else
                   'Добавить atlas_browser для публичных сайтов — ' + command) + ' --apply')
        elif args.undo:
            print('Подключение удалено. Перезапустите клиент.')
        else:
            print('Подключение сохранено. В новой сессии проверьте инструмент atlas_browser.')
            print('Отменить — ' + command + ' --undo --apply')
        return
    print(json.dumps(output))


if __name__ == '__main__':
    try:
        main()
    except ModuleNotFoundError as e:
        raise SystemExit('Missing Python module: ' + e.name)
    except Exception:
        raise SystemExit('Cannot safely read or update client settings. Check the file format and permissions.')
