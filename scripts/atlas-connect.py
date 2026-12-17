"""Register one prepared stdio server in a default, owner-local client profile."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile

HOME = Path.home()
ATLAS = HOME / '.config/road-map-journal/atlas'
CLIENTS = {
    'openclaw': ('.openclaw/openclaw.json', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH'),
    'codex': ('.codex/config.toml', 'CODEX_HOME'),
    'hermes': ('.hermes/config.yaml', 'HERMES_HOME'),
    'dsh': ('.dsh/cordis.patch.yml', 'DSH_HOME'),
}
OPENCLAW_TOOLS = {'atlas-reader': ['search', 'describe', 'call'], 'atlas-rmj': ['card', 'assignment']}


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def server(reader):
    check = subprocess.run(['node', str(Path(__file__).with_name('setup-atlas.mjs')), '--doctor'],
                           capture_output=True, timeout=30)
    key = 'reader' if reader else 'mcp'
    require(check.returncode == 0 and json.loads(check.stdout).get(key),
            'Check ./atlas doctor and prepare the selected component first.')
    if reader:
        return json.loads((ATLAS / 'hub-reader.json').read_bytes())
    return {'command': str(HOME / '.local/bin/atlas-rmj-mcp')}


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'Duplicate configuration key.')
    return result


def edit(host, text, name, entry):
    # Parse before and after the edit. Preserve TOML and YAML comments verbatim.
    if host == 'openclaw':
        doc = json.loads(text or '{}', object_pairs_hook=unique)
        require(not any(k in text for k in ('"$include"', '"__proto__"')), 'Review included settings manually.')
        servers = doc.setdefault('mcp', {}).setdefault('servers', {})
        require(name not in servers, 'Server name already configured.')
        names = OPENCLAW_TOOLS[name]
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
        require(isinstance(items, list) and name not in text, 'Check existing DSH patches.')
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
    parser.add_argument('host', choices=CLIENTS)
    for flag in ['reader', 'undo', 'apply']:
        parser.add_argument('--' + flag, action='store_true')
    args = parser.parse_args()
    file, *overrides = CLIENTS[args.host]
    path = HOME / file
    for key in overrides:
        expected = path if key.endswith('_PATH') else path.parent
        require(not os.environ.get(key) or Path(os.environ[key]) == expected, 'Review custom client paths manually.')
    name = 'atlas-reader' if args.reader else 'atlas-rmj'
    backup = ATLAS / (args.host + '.bak-' + name)
    if path.parent.exists():
        parent = path.parent.stat()
        require(parent.st_uid == os.getuid() and not parent.st_mode & 0o022, 'Expected a private client directory.')
    text = read(path)
    saved = read(backup)
    action = 'undo' if args.undo else 'add'
    if saved is not None:
        require(not backup.stat().st_mode & 0o077, 'Check backup permissions.')
        record = json.loads(saved)
        require(text is not None and hashlib.sha256(text.encode()).hexdigest() == record['after'],
                'Client changed since registration. Review the backup or undo later changes first.')
        if args.undo:
            if args.apply:
                if record['before'] is None:
                    require(read(path) == text, 'Client changed during undo.')
                    path.unlink()
                else:
                    write(path, text, record['before'], record['mode'])
                backup.unlink()
        else:
            server(args.reader)
            action = 'unchanged'
    else:
        require(not args.undo, 'No managed registration to undo.')
        result = edit(args.host, text or '', name, server(args.reader))
        if args.apply:
            mode = stat.S_IMODE(path.stat().st_mode) if text is not None else None
            record = dict(before=text, mode=mode, after=hashlib.sha256(result.encode()).hexdigest())
            write(backup, None, json.dumps(record), 0o600)
            try:
                write(path, text, result, 0o600)
            except BaseException:
                if read(path) == text:
                    backup.unlink()
                raise
    output = dict(mode='applied' if args.apply else 'preview', action=action, host=args.host,
                  config=str(path), backup=str(backup), server=name)
    if args.host == 'openclaw' and not args.undo:
        output['tools'] = [name + '__' + tool for tool in OPENCLAW_TOOLS[name]]
        if action == 'unchanged':
            allowed = json.loads(text).get('tools', {}).get('allow', [])
            require(not allowed or set(output['tools']).issubset(allowed),
                    'Old OpenClaw registration lacks tool grants. Review tools.allow or undo and reconnect.')
    print(json.dumps(output))


if __name__ == '__main__':
    try:
        main()
    except ModuleNotFoundError as e:
        raise SystemExit('Missing Python module: ' + e.name)
    except Exception:
        raise SystemExit('Cannot safely read or update client settings. Check the file format and permissions.')
