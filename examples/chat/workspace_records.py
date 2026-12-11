"""Bounded, read-only access to the owner's workspace records."""
import json
import os
from itertools import islice
import stat
from pathlib import Path


MAX_LIMIT = 100
MAX_LINE = 4096


def workspace_root():
    configured = os.environ.get('ROADCTL_WORKSPACE')
    if configured:
        return Path(configured).expanduser()
    pointer = Path.home() / '.local/share/road-map-journal/workspace'
    try:
        configured = pointer.read_text(encoding='utf-8').strip()
    except FileNotFoundError:
        configured = ''
    return Path(configured).expanduser() if configured else Path.home() / 'projects/agent-workspace'


def _parts(path):
    if not isinstance(path, str) or '\x00' in path:
        raise ValueError('invalid path')
    p = Path(path)
    if p.is_absolute() or any(x in ('..', '.git') or x == '.env' or x.startswith('.env.') for x in p.parts):
        raise ValueError('path is outside the accessible workspace')
    return p.parts


def _open(root, parts, directory=False):
    flags = os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(root, flags | os.O_DIRECTORY)
    try:
        for i, part in enumerate(parts):
            child = os.open(part, flags | (os.O_DIRECTORY if i < len(parts) - 1 or directory else 0), dir_fd=fd)
            os.close(fd)
            fd = child
        mode = os.fstat(fd).st_mode
        if not (stat.S_ISDIR(mode) if directory else stat.S_ISREG(mode)):
            raise ValueError('not a regular file or directory')
        return fd
    except BaseException:
        os.close(fd)
        raise


def _page(items, offset, limit):
    page = []
    size = 0
    for item in islice(items, offset, None):
        length = len(json.dumps(item, ensure_ascii=False))
        if len(page) == limit or (page and size + length > 7400):
            return {'items': page, 'next_offset': offset + len(page)}
        page.append(item)
        size += length + 2
    return {'items': page, 'next_offset': None}


def _lines(fd):
    with os.fdopen(fd, 'r', encoding='utf-8') as file:
        number, column = 1, 0
        while chunk := file.readline(1000):
            if '\x00' in chunk:
                raise ValueError('binary record')
            yield {'line': number, 'column': column, 'text': chunk.rstrip('\n')}
            if chunk.endswith('\n'):
                number, column = number + 1, 0
            else:
                column += len(chunk)


def lookup(action, params):
    if not isinstance(params, dict):
        raise ValueError('params must be an object')
    offset, limit = params.get('offset', 0), params.get('limit', 20)
    if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= MAX_LIMIT:
        raise ValueError('invalid pagination')
    root = workspace_root()
    parts = _parts(params.get('path', '.'))
    if action == 'workspace_list':
        fd = _open(root, parts, directory=True)
        try:
            entries = []
            with os.scandir(fd) as scan:
                for entry in scan:
                    try:
                        _parts(entry.name)
                        if entry.is_dir(follow_symlinks=False):
                            entries.append({'name': entry.name, 'type': 'directory'})
                        elif entry.is_file(follow_symlinks=False):
                            entries.append({'name': entry.name, 'type': 'file'})
                    except (ValueError, OSError):
                        continue
            return _page(sorted(entries, key=lambda x: x['name']), offset, limit)
        finally:
            os.close(fd)
    if action == 'workspace_read':
        fd = _open(root, parts)
        records = _lines(fd)
        try:
            return _page(records, offset, limit)
        finally:
            records.close()
    if action != 'workspace_search':
        raise ValueError('unknown action')
    query = params.get('query')
    if not isinstance(query, str) or not query or len(query) > MAX_LINE:
        raise ValueError('invalid query')
    query = query.casefold()
    start = root.joinpath(*parts)
    os.close(_open(root, parts, directory=True))
    skipped = 0

    def matches():
        nonlocal skipped
        for current, dirs, files in os.walk(start, followlinks=False):
            dirs[:] = sorted(d for d in dirs if not Path(current, d).is_symlink() and d != '.git' and d != '.env' and not d.startswith('.env.'))
            for name in sorted(files):
                relative = Path(current, name).relative_to(root).as_posix()
                try:
                    records = _lines(_open(root, _parts(relative)))
                    try:
                        tail = ''
                        for part in records:
                            if part['line'] == 1 and part['column'] == 0 and query in relative.casefold():
                                yield {'path': relative}
                            if part['column'] == 0:
                                tail = ''
                            content = tail + part['text'].casefold()
                            if query in content:
                                yield {'path': relative, **part}
                            tail = content[-(len(query)-1):] if len(query) > 1 else ''
                    finally:
                        records.close()
                except (OSError, ValueError):
                    skipped += 1
    found = matches()
    try:
        page = _page(found, offset, limit)
        return {**page, 'skipped': skipped}
    finally:
        found.close()
