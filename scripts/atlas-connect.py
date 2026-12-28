"""Register one prepared stdio server in a default, owner-local client profile."""
import argparse
import fcntl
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


def browser_server(host, apply, human):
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
        if human:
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


def add_openclaw(text, name, entry, tools, spans):
    # Insert into existing containers. A full JSON rewrite would force the undo
    # record to keep unrelated client settings, possibly even credentials.
    source = text or '{}'

    def checked(pairs):
        obj = unique(pairs)
        require(not {'$include', '__proto__'} & obj.keys(), 'Review included settings manually.')
        return obj

    decoder = json.JSONDecoder(object_pairs_hook=checked)
    doc = decoder.decode(source)
    pieces = []
    space = re.compile(r'\s*')

    def end(*path):
        start = 0
        for key in path:
            pos = source.index('{', start) + 1
            while True:
                k, pos = decoder.raw_decode(source, space.match(source, pos).end())
                pos = space.match(source, source.index(':', pos) + 1).end()
                if k == key:
                    start = pos
                    break
                _, pos = decoder.raw_decode(source, pos)
                pos = source.index(',', pos) + 1
        return decoder.raw_decode(source, space.match(source, start).end())[1] - 1

    def append(path, container, item):
        data = json.dumps(item, ensure_ascii=False, allow_nan=False)[1:-1]
        pieces.append((end(*path), (', ' if container else '') + data))

    names = tools or OPENCLAW_TOOLS[name]
    server = dict(entry, toolFilter={'include': names})
    mcp = doc.get('mcp', {})
    servers = mcp.get('servers', {})
    require(name not in servers, 'Server name already configured.')
    if 'mcp' not in doc:
        append((), doc, {'mcp': {'servers': {name: server}}})
    elif 'servers' not in mcp:
        append(('mcp',), mcp, {'servers': {name: server}})
    else:
        append(('mcp', 'servers'), servers, {name: server})
    doc.setdefault('mcp', {}).setdefault('servers', {})[name] = server
    allowed = doc.get('tools', {}).get('allow', [])
    require(isinstance(allowed, list), 'Check OpenClaw tools.allow.')
    missing = [name + '__' + t for t in names if name + '__' + t not in allowed]
    if allowed and missing:
        append(('tools', 'allow'), allowed, missing)
        allowed.extend(missing)
    for start, data in sorted(pieces, reverse=True):
        source = source[:start] + data + source[start:]
        if spans is not None:
            spans.append([start, start + len(data)])
    require(decoder.decode(source) == doc, 'Cannot preserve OpenClaw settings.')
    return source


def toml():
    try:
        import tomllib
    except ImportError:
        import tomli as tomllib
    return tomllib


def edit(host, text, name, entry, tools=None, spans=None):
    try:
        return render_config(host, text, name, entry, tools, spans)
    except ModuleNotFoundError as e:
        if e.name not in ('yaml', 'tomli'):
            raise
        need = 'PyYAML' if e.name == 'yaml' else 'Python 3.11+ или tomli для Python 3.10'
        hint = ' Готовая настройка без записи — ./atlas connect mcp browser' if name == 'atlas-browser' else ''
        raise SystemExit('Для проверки существующих настроек нужен ' + need + '. Файл не изменён.' + hint)


def render_config(host, text, name, entry, tools, spans):
    if host == 'openclaw':
        return add_openclaw(text, name, entry, tools, spans)
    prefix = text + ('\n' if text and not text.endswith('\n') else '')
    if host == 'codex':
        tomllib = toml() if text else None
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
            block = yaml.safe_dump({name: entry}, default_flow_style=True, sort_keys=False, width=100000).strip()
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


def undo_record(before, after, mode, spans=None):
    # Only hashes and ranges are persisted. Positions count Unicode characters.
    record = dict(mode=mode, after=digest(after))
    if not before:
        return dict(record, before=before)
    if not spans:
        start = len(os.path.commonprefix([before, after]))
        end = start + len(after) - len(before)
        spans = [[start, end]]
    if len(spans) == 1:
        record['insertion'] = spans[0]
    else:
        record['insertions'] = spans
    record['original'] = digest(before)
    original_text(after, record)
    return record


def original_text(text, record):
    require(text is not None and digest(text) == record['after'],
            'Client changed since registration. Review the settings before making changes.')
    if 'before' in record:
        return record['before']  # Also reads full backups from earlier versions.
    spans = record['insertions'] if 'insertions' in record else [record['insertion']]
    for start, end in reversed(spans):
        require(0 <= start < end <= len(text), 'Invalid client undo record.')
        text = text[:start] + text[end:]
    require(digest(text) == record['original'], 'Invalid client undo record. Review the configuration manually.')
    return text


def saved_server(host, text, name):
    # Only used while replaying a later layer of a hash-checked configuration.
    # Never look up or execute a launcher while undoing another one.
    if host == 'openclaw':
        entry = json.loads(text, object_pairs_hook=unique)['mcp']['servers'][name]
        enabled = entry.pop('toolFilter')['include']
        return entry, enabled
    if host == 'codex':
        return toml().loads(text)['mcp_servers'][name], None
    import yaml
    doc = yaml.safe_load(text)
    if host == 'hermes':
        return doc['mcp_servers'][name], None
    patch, = (item for group in doc if isinstance(group, dict)
              for item in group.get('insert', []) if isinstance(item, dict) and item.get('id') == 'mcp-' + name)
    return patch['config'], None


def change(host, text, mode, entries, name, entry, tools, undo):
    # The receipt is ordered. Remove only the chosen layer, then rebuild the
    # newer ones with their original launchers and permissions, entirely in memory.
    layers = entries.copy()
    if host == 'claude':
        result, record = claude_change(text, name, entry, entries.get(name), undo)
        if undo:
            del layers[name]
        else:
            if entries:
                first = next(iter(entries.values()))
                record = dict(record, created=first['created'], had_servers=first['had_servers'])
            layers[name] = record
        return result, 0o600 if mode is None else mode & 0o600, layers

    remaining = []
    if name in layers:
        while layers:
            key, record = layers.popitem()
            before = original_text(text, record)
            if key == name:
                if not undo:
                    expected = edit(host, before or '', key, entry, tools)
                    # Older OpenClaw records used a full JSON reformat.
                    match = expected == text or (host == 'openclaw' and
                                                  json.loads(expected) == json.loads(text, object_pairs_hook=unique))
                    require(match, 'Registration differs. Undo it before reconnecting or changing tools.')
                    return None, None, entries  # No write for an unchanged registration.
                text, mode = before, record['mode']
                break
            if undo:
                remaining.append((key, *saved_server(host, text, key)))
            text, mode = before, record['mode']
    else:
        if layers:
            original_text(text, next(reversed(layers.values())))
        remaining.append((name, entry, tools))
    for key, item, allowed in reversed(remaining):
        spans = []
        result = edit(host, text or '', key, item, allowed, spans)
        layers[key] = undo_record(text, result, mode, spans)
        text, mode = result, 0o600
    return text, mode, layers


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


def receipt(path, text, name):
    raw = read(path)
    if raw is None:
        return None, {}, None
    require(not path.stat().st_mode & 0o077, 'Check backup permissions.')
    data = json.loads(raw, object_pairs_hook=unique)
    if 'entries' not in data:
        return raw, {name: data}, None  # Older single-server receipt.
    entries = data['entries']
    pending = data.get('pending')
    if pending:
        actual = digest(text) if text is not None else None
        require(actual in (pending['before'], pending['after']),
                'Client changed during setup. Review the configuration before continuing.')
        if actual == pending['after']:
            entries = pending['entries']
    return raw, entries, pending


def replace(path, previous, content, mode):
    if content is None:
        require(read(path) == previous, 'Configuration changed during undo.')
        path.unlink()
    else:
        write(path, previous, content, mode)


def commit(path, text, result, mode, backup, raw, entries, updated):
    # A single private receipt holds both possibilities until the profile swaps.
    # A restart can tell which side won without retaining either file's contents.
    require(backup.parent.resolve() == backup.parent, 'Refusing redirected client records.')
    backup.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    directory = os.open(backup.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022, 'Expected a private client records directory.')
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit('Another client update is in progress.')
        require(read(path) == text and read(backup) == raw, 'Configuration changed during setup.')
        if result != text:
            pending = dict(before=digest(text) if text is not None else None,
                           after=digest(result) if result is not None else None, entries=updated)
            pending.update(name=next(iter(entries.keys() ^ updated.keys())), undo=len(updated) < len(entries))
            stage = json.dumps(dict(entries=entries, pending=pending))
            write(backup, raw, stage, 0o600)
            try:
                replace(path, text, result, mode)
            except BaseException:
                if read(path) == text:
                    replace(backup, stage, raw, 0o600)
                raise
            raw = stage
        replace(backup, raw, json.dumps(dict(entries=updated)) if updated else None, 0o600)
    finally:
        os.close(directory)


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
    for flag in ['undo', 'apply', 'json']:
        parser.add_argument('--' + flag, action='store_true')
    args = parser.parse_args()
    human = sys.stdout.isatty() and not args.json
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
            entry = browser_server(args.host, args.apply, human)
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
    # Keep existing component-specific records readable. New installations
    # share one receipt per client, independent of which module was installed first.
    if not backup.exists() and not backup.is_symlink():
        backup = HOME / '.local/share/atlas/connections' / (args.host + '.json')
    text = read(path)
    saved, entries, pending = receipt(backup, text, name)
    recovery = pending and pending.get('name') == name and name not in entries and pending.get('undo')
    require(name in entries or not args.undo or recovery, 'No managed registration to undo.')
    action = 'undo' if args.undo else 'unchanged' if name in entries else 'add'
    mode = stat.S_IMODE(path.stat().st_mode) if text is not None else None
    if args.host == 'openclaw' and action == 'unchanged':
        allowed = json.loads(text).get('tools', {}).get('allow', [])
        require(not allowed or all(name + '__' + t in allowed for t in tools),
                'Old OpenClaw registration lacks tool grants. Review tools.allow or undo and reconnect.')
    if args.undo and recovery:
        result, updated = text, entries
    else:
        result, mode, updated = change(args.host, text, mode, entries, name,
                                       None if args.undo else entry, tools, args.undo)
    if args.apply and (action != 'unchanged' or pending):
        commit(path, text, text if action == 'unchanged' else result, mode, backup, saved, entries, updated)
    output = dict(mode='applied' if args.apply else 'preview', action=action, host=args.host,
                  config=str(path), backup=str(backup), server=name)
    if args.scope and not args.undo:
        output.update(ready=True, tool='atlas_browser', launcher=entry,
                      next='Restart the client and try atlas_browser.' if args.apply or action == 'unchanged' else
                           './atlas connect ' + args.host + ' browser --apply')
    if args.host == 'claude':
        output['scope'] = 'user'
    if args.extension and not args.undo:
        output['launcher'] = str(HOME / '.local/bin' / (args.extension + '-mcp'))
        output['scope'] = 'selected tools' if tools else 'all tools exposed by launcher'
    if args.host == 'openclaw' and not args.undo:
        output['tools'] = [name + '__' + tool for tool in tools]
    if not human:
        print(json.dumps(output))
        return
    command = './atlas connect ' + args.host
    if args.scope:
        command += ' browser'
    elif args.extension:
        command += ' --extension ' + args.extension
    elif args.reader:
        command += ' --reader' + (' --reader-name ' + args.reader_name if args.reader_name else '')
    print('Atlas · ' + args.host + ' · ' + name)
    print('Файл подключения — ~/' + CLIENTS[args.host][0])
    if not args.undo:
        if args.scope:
            print('Публичные сайты · временный профиль · HTTPS GET без POST')
        if output.get('tools'):
            print('Инструменты — ' + ', '.join(output['tools']))
    if not args.apply and action != 'unchanged':
        command += ''.join(' --tool ' + t for t in args.tool)
        print('Предпросмотр. Файлы не изменены.')
        print(('Удалить только это подключение — ' + command + ' --undo' if args.undo else
               'Добавить подключение — ' + command) + ' --apply')
    elif args.undo:
        print('Подключение удалено. Перезапустите клиент, чтобы он перечитал настройки.')
    else:
        print('Подключение уже настроено.' if action == 'unchanged' else 'Подключение сохранено.')
        print('В новой сессии проверьте инструмент atlas_browser.' if args.scope else
              'Проверьте доступ в новой сессии клиента.')
        print('Предпросмотр отключения — ' + command + ' --undo')


if __name__ == '__main__':
    try:
        main()
    except ModuleNotFoundError as e:
        raise SystemExit('Missing Python module: ' + e.name)
    except Exception:
        raise SystemExit('Cannot safely read or update client settings. Check the file format and permissions.')
