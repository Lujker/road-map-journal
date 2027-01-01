"""Synthetic preview regression. No real repository or database is used."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class Preview(unittest.TestCase):
    def test_isolated_comparison(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            env = dict(PATH='/usr/bin:/bin', HOME=d, GIT_CONFIG_NOSYSTEM='1')
            def git(*args):
                return subprocess.check_output(['git', *args], cwd=d, env=env).decode().strip()

            git('init', '-q')
            def tree(content):
                (root/'file').write_text(content)
                git('add', 'file')
                return git('write-tree')
            base = tree('old\n')
            a = tree('A\n')
            b = tree('B\n')
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                'commit', '-qm', 'B')
            (root/'untracked').write_text('preserve')
            def row(ref, src, dst, project='one'):
                return dict(ref=ref, project=project, base=src, tree=dst)
            rows = [row('a',base,b),row('b',base,a),row('c',base,b),
                    row('d',b,a),row('e',base,'0'*40),row('f',base,b,'two')]
            def run():
                return subprocess.check_output([sys.executable,
                    str(Path(__file__).with_name('atlas-review-preview.py').resolve()),
                    'one='+d,'two='+d], input=json.dumps(rows).encode(), cwd=d, env=env)
            before = git('status', '--porcelain'), git('write-tree'), git('rev-parse','HEAD')
            data = run()
            self.assertEqual(data,run())
            result = json.loads(data)
            self.assertEqual([x['status'] for x in result],
                ['reverse-match','diverged','duplicate','applicable','unknown','reverse-match'])
            self.assertEqual(result[2]['original'],'a')
            self.assertEqual(before,(git('status','--porcelain'),git('write-tree'),git('rev-parse','HEAD')))
            self.assertEqual((root/'untracked').read_text(),'preserve')
            self.assertEqual((root/'file').read_text(),'B\n')


if __name__ == '__main__':
    unittest.main()
