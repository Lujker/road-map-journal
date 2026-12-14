"""Cross-channel recovery against the actual assignment CLI on an isolated board."""
import json
import shutil
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from engine import Engine


class ConversationTest(unittest.TestCase):
    def test_large_status_keeps_receipt_result_and_basis_visible(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = Engine(Path(directory) / 'chat.db', directory, None)
            instruction = {'source': 'telegram:7:5', 'text': 'x' * 500}
            item = {'id': 'assignment', 'created': 'today', 'executor': 'worker',
                    'outcome': 'y' * 500, 'instruction': instruction}
            receipts = [{'source': instruction['source'], 'instruction': instruction['text'],
                         'result': 'BLUE', 'basis': 'read fixture.txt ' + 'z' * 5000}]
            with patch('engine.worker_receipts', return_value=receipts):
                output = engine._describe(item)
            for fact in ('Получено исполнителем', 'Результат: BLUE', 'Основание: read fixture.txt', 'sha256:'):
                self.assertIn(fact, output)
            self.assertLess(len(output), 3000)
            artifact, = Path(engine.db + '.artifacts').glob('*.json')
            self.assertEqual(json.loads(artifact.read_text())['worker_receipts'], receipts)

    def test_scoped_instruction_after_restart_and_repeated_confirmation(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            shutil.copytree(Path(__file__).resolve().parents[1] / 'board-example/board', project / 'board')
            db = project / 'chat.db'
            actions = []
            def model(text, context, native):
                return actions.pop(0), 'native-session'

            def run(channel, seq, text, action):
                if action.get('action') != 'confirm':
                    actions.append(action)
                return Engine(db, project, model).handle(channel, 'owner', str(seq), text, f'{channel}:{seq}')

            def propose(card, seq):
                proposal = run('telegram', seq, 'read ' + card, {
                    'action': 'propose', 'assignment': {'outcome': 'Read ' + card, 'completion': 'quote',
                                                        'executor': 'dsh', 'cards': [card]}})
                return 'подтверждаю ' + proposal.rsplit(' ', 1)[-1]

            confirm = propose('W-3', 1)
            engine = Engine(db, project, model)
            with patch.object(engine, '_output', side_effect=RuntimeError('after roadctl save')):
                with self.assertRaises(RuntimeError):
                    engine.handle('tui', 'owner', '2', confirm, 'tui:2')
            first = json.loads(run('tui', 3, confirm, {'action': 'confirm'}))['id']
            self.assertEqual(len(engine._road('list')), 1)
            second = json.loads(run('tui', 5, propose('W-5', 4), {'action': 'confirm'}))['id']
            note = {'action': 'propose_instruction', 'assignment_id': first, 'note': 'Only UTF-8'}
            self.assertIn('К какой работе', run('telegram', 6, first + ' ' + second, note))
            self.assertIn('К какой работе', run('telegram', 60, 'Read W-3 и Read W-5', note))
            proposal = run('telegram', 7, 'Для Read W-3 только UTF-8', note)
            self.assertIn('Read W-3', proposal)
            reply = 'подтверждаю ' + proposal.rsplit(' ', 1)[-1]
            saved = run('telegram', 8, reply, {'action': 'confirm'})
            self.assertEqual(engine.handle('telegram', 'owner', '8', reply, 'telegram:8'), saved)
            self.assertEqual(len(engine._road('show', first)['instructions']), 1)
            self.assertFalse(engine._road('show', second).get('instructions'))
            actions.extend([{'action': 'show', 'assignment_id': first}, {'action': 'reply', 'reply': 'telegram:7 telegram:8 не подтверждено'}])
            summary = Engine(db, project, model).handle('tui', 'owner', '9', first, 'tui:9')
            self.assertIn('telegram:7', summary)
            self.assertIn('telegram:8', summary)
            self.assertIn('не подтверждено', summary)
            self.assertEqual(sqlite3.connect(db).execute('SELECT count(*) FROM turns').fetchone()[0], 10)
            decision = engine.handle('tui', 'owner', '10', '/source telegram:8', 'tui:10')
            self.assertIn(reply, decision)
            self.assertIn(first, decision)
            missing = engine.handle('tui', 'other', '10', '/source telegram:8', 'tui:other10')
            self.assertIn('не найден', missing)
            with self.assertRaisesRegex(ValueError, 'project'):
                Engine(db, project / 'other', model)
