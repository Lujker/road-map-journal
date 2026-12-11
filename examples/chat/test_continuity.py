import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import Engine


class Model:
    continuity_enabled = True

    def __init__(self):
        self.calls = []
        self.generation = 0
        self.fail_summary = False
        self.fail_fresh = False

    def __call__(self, text, context, native):
        self.calls.append((text, context, native))
        if text.startswith('Prepare a bounded handoff'):
            if self.fail_summary:
                raise RuntimeError('summary failed')
            previous = context['previous_handoff']
            return {'action': 'reply', 'reply': json.dumps({
                'goal': (previous['goal'] + ' / ' if previous else '') + 'goal',
                'decisions': 'decision', 'open_items': 'open', 'sources': 'source:1'})}, native
        if native is None:
            if self.fail_fresh:
                raise RuntimeError('fresh failed')
            self.generation += 1
            native = f'session-{self.generation}'
        return {'action': 'reply', 'reply': 'answer'}, native


class ContinuityTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = str(Path(self.tmp.name) / 'db')
        self.model = Model()
        self.engine = Engine(self.db, self.tmp.name, self.model)
        self.engine._road = lambda *args: []
        self.limit = patch('continuity.TURN_LIMIT', 2)
        self.limit.start()
        self.addCleanup(self.limit.stop)

    def turn(self, n):
        return self.engine.handle('tui', 'owner', str(n), f'question {n}', f'source:{n}')

    def test_multiple_rotations_keep_handoff_and_originals(self):
        for n in range(1, 6):
            self.turn(n)
        summaries = [call for call in self.model.calls if call[0].startswith('Prepare a bounded handoff')]
        self.assertEqual(len(summaries), 2)
        self.assertEqual(summaries[1][1]['previous_handoff']['goal'], 'goal')
        fresh = [call for call in self.model.calls if call[2] is None]
        self.assertEqual(fresh[-1][1]['handoff']['goal'], 'goal / goal')
        with sqlite3.connect(self.db) as c:
            self.assertEqual(c.execute('SELECT count(*) FROM turns WHERE response IS NOT NULL').fetchone()[0], 5)
            self.assertEqual(c.execute('SELECT native FROM sessions').fetchone()[0], 'session-3')
        self.assertIn('question 1', self.engine.handle('tui', 'owner', 'source', '/source source:1', 's'))

    def test_resumed_session_does_not_reinsert_discarded_turns(self):
        with patch('continuity.TURN_LIMIT', 8):
            for i in range(1, 11):
                self.turn(i)
        resumed = self.model.calls[-1]
        self.assertEqual(resumed[2], 'session-2')
        self.assertEqual([turn[2] for turn in resumed[1]['history']], [f'question {i}' for i in range(5, 10)])

    def test_failures_preserve_native_and_pending(self):
        self.turn(1)
        self.turn(2)
        with sqlite3.connect(self.db) as c:
            c.execute('UPDATE sessions SET pending=?', (json.dumps({'token': 'abcdefgh'}),))
        self.model.fail_summary = True
        self.turn(3)
        with sqlite3.connect(self.db) as c:
            self.assertEqual(c.execute('SELECT native FROM sessions').fetchone()[0], 'session-1')
            self.assertEqual(json.loads(c.execute('SELECT pending FROM sessions').fetchone()[0])['token'], 'abcdefgh')
        self.model.fail_summary = False
        self.model.fail_fresh = True
        with self.assertRaises(RuntimeError):
            self.turn(4)
        with sqlite3.connect(self.db) as c:
            self.assertEqual(c.execute('SELECT native FROM sessions').fetchone()[0], 'session-1')
            self.assertEqual(c.execute('SELECT count(*) FROM chat_continuity').fetchone()[0], 0)


if __name__ == '__main__':
    unittest.main()
