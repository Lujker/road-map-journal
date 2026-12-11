import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from workspace_records import lookup, workspace_root


class WorkspaceRecordsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'workspace'
        self.root.mkdir()
        self.env = patch.dict(os.environ, {'ROADCTL_WORKSPACE': str(self.root)})
        self.env.start()
        self.addCleanup(self.env.stop)
        (self.root / 'docs').mkdir()
        (self.root / 'docs' / 'graph.canvas').write_text('First\nStraße\nlast\n', encoding='utf-8')
        (self.root / 'info.json').write_text('{"text":"STRASSE"}', encoding='utf-8')
        (self.root / '.env').write_text('secret')
        (self.root / '.git').mkdir()
        (self.root / '.git' / 'config').write_text('secret')
        (self.root / 'outside').symlink_to(self.tmp.name, target_is_directory=True)
        os.mkfifo(self.root / 'fifo')

    def test_list_read_and_search_paginate(self):
        page = lookup('workspace_list', {'limit': 1})
        self.assertEqual(page['items'], [{'name': 'docs', 'type': 'directory'}])
        self.assertEqual(page['next_offset'], 1)
        self.assertEqual(lookup('workspace_read', {'path': 'docs/graph.canvas', 'offset': 1, 'limit': 1})['items'][0]['text'], 'Straße')
        results = lookup('workspace_search', {'query': 'strasse', 'limit': 1})
        self.assertEqual(results['items'][0]['path'], 'info.json')
        self.assertEqual(results['next_offset'], 1)
        self.assertEqual(lookup('workspace_search', {'query': 'strasse', 'offset': 1})['items'][0]['path'], 'docs/graph.canvas')
        self.assertEqual(lookup('workspace_search', {'query': 'graph.canvas'})['items'][0]['path'], 'docs/graph.canvas')

    def test_denies_unsafe_paths_and_handles_long_lines(self):
        for path in ('../secret', '/etc/passwd', '.git/config', '.env', 'outside/secret', 'fifo'):
            with self.subTest(path=path), self.assertRaises((ValueError, OSError)):
                lookup('workspace_read', {'path': path})
        (self.root / 'long.md').write_text('x' * 5000 + 'needle\n', encoding='utf-8')
        line = lookup('workspace_read', {'path': 'long.md'})['items'][0]
        self.assertEqual(line['column'], 0)
        self.assertIn('needle', lookup('workspace_read', {'path': 'long.md', 'offset': 5})['items'][0]['text'])
        self.assertLessEqual(len(line['text']), 4096)
        self.assertEqual(lookup('workspace_search', {'query': 'needle'})['items'][0]['line'], 1)

    def test_workspace_resolution(self):
        self.assertEqual(workspace_root(), self.root)
        with patch.dict(os.environ, {'ROADCTL_WORKSPACE': '', 'HOME': self.tmp.name}):
            pointer = Path(self.tmp.name) / '.local/share/road-map-journal/workspace'
            pointer.parent.mkdir(parents=True)
            pointer.write_text(str(self.root) + '\n')
            self.assertEqual(workspace_root(), self.root)
            pointer.unlink()
            self.assertEqual(workspace_root(), Path(self.tmp.name) / 'projects/agent-workspace')


if __name__ == '__main__':
    unittest.main()
