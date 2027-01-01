"""Offline Git comparison. Input on stdin contains only refs and immutable revisions.
Pass trusted project=checkout mappings separately. Never load a path from the queue.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


def audit(rows, roots):
    output = []
    for project, root in sorted(roots.items()):
        group = [row for row in rows if row['project'] == project]
        if not group:
            continue
        with tempfile.TemporaryDirectory() as d:
            env = dict(PATH='/usr/bin:/bin', HOME=d, GIT_CONFIG_NOSYSTEM='1',
                       GIT_NO_LAZY_FETCH='1', GIT_OPTIONAL_LOCKS='0', LC_ALL='C')

            def git(*args, data=None, cwd=d, check=True):
                return subprocess.run(['git', *args], input=data, capture_output=True,
                                      env=env, cwd=cwd, check=check, timeout=15)

            def head():
                return git('rev-parse', '--verify', 'HEAD', cwd=root).stdout.decode().strip()

            sha = head()
            objects = git('rev-parse', '--path-format=absolute', '--git-path', 'objects', cwd=root)
            git('init', '-q')
            env['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = objects.stdout.decode().strip()
            git('read-tree', sha)
            seen = {}
            for row in group:
                item = dict(row, head=sha, status='unknown')
                output.append(item)
                base, tree = row['base'], row['tree']
                if not all(isinstance(s, str) and re.fullmatch('[a-f0-9]{40}', s) for s in (base, tree)):
                    continue
                try:
                    if git('cat-file', '-t', tree).stdout != b'tree\n':
                        continue
                    patch = git('diff', '--binary', '--no-ext-diff', '--no-textconv',
                                '--no-renames', base, tree).stdout
                    if not patch:
                        continue
                    item['files'] = len(git('diff', '--name-only', '-z', '--no-renames', base, tree).stdout.split(b'\0'))-1
                    if patch in seen:
                        item.update(status='duplicate', original=seen[patch])
                        continue
                    def applies(*extra):
                        return git('apply', '--cached', '--check', *extra, data=patch, check=False).returncode == 0
                    forward, reverse = applies(), applies('--reverse')
                    item['status'] = {(False, True): 'reverse-match', (True, False): 'applicable',
                                      (False, False): 'diverged', (True, True): 'ambiguous'}[forward, reverse]
                    seen[patch] = row['ref']
                except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                    continue
            if head() != sha:
                raise RuntimeError('HEAD changed, discard preview')
    if len(output) != len(rows):
        raise ValueError('Missing checkout mapping')
    return output


if __name__ == '__main__':
    mapping = dict(arg.split('=', 1) for arg in sys.argv[1:])
    print(json.dumps(audit(json.load(sys.stdin), {p: Path(r).resolve(strict=True) for p,r in mapping.items()}), indent=2))
