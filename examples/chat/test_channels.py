import json
import shutil
import tempfile
import unittest
from pathlib import Path

from channels import dispatch
from engine import Engine as ConversationEngine


class Engine:
    project = '/project'

    def __init__(self, db):
        self.db = db
        self.calls = []

    def _road(self, command, *args):
        items = [{'id': 'a-1', 'outcome': 'Первая задача', 'state': 'open'},
                 {'id': 'a-2', 'outcome': 'Вторая задача', 'state': 'open'}]
        return items if command == 'list' else next(item for item in items if item['id'] == args[0])

    def _describe(self, item):
        return item['outcome']

    def handle(self, *args, **kwargs):
        self.calls.append(args)
        return 'handled'


class DispatchTest(unittest.TestCase):
    def test_help_profile_and_usage_skip_model(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = ConversationEngine(Path(directory) / 'chat.db', directory, None)
            for name, expected in [('/who', 'effort'), ('/usage', 'пока нет'), ('/help', '/activity'), ('/typo', '/help')]:
                self.assertIn(expected, dispatch(engine, 'tui', 'owner', '1', name, 'source'))

    def test_selection_and_clarification(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = Engine(str(Path(directory) / 'chat.db'))
            def turn(channel, conversation, text):
                return dispatch(engine, channel, conversation, '1', text, 'source')
            turn('tui', 'owner', '/list')
            self.assertIn('Первая задача', turn('tui', 'owner', '/use 1'))
            self.assertEqual('Первая задача', turn('telegram', 'owner', '/show'))
            self.assertEqual('handled', turn('tui', 'other', '/clarify текст'))
            self.assertEqual('handled', turn('telegram', 'owner', '/clarify подробнее'))
            self.assertEqual('/clarify подробнее', engine.calls[-1][3])
            self.assertIn('неоднозначно', turn('tui', 'owner', '/use задача'))

    def test_real_board_cross_channel_selection_confirmation_and_replay(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            shutil.copytree(Path(__file__).resolve().parents[1] / 'board-example/board', project / 'board')
            engine = ConversationEngine(project / 'chat.db', project, None)
            for card, title in [('W-3', 'CSV'), ('W-5', 'Фильтр')]:
                path = project / 'proposal.json'
                path.write_text(json.dumps({'cards': [card], 'outcome': title, 'executor': 'worker',
                    'completion': 'готово', 'instruction': {'text': title, 'source': 'fixture:' + card}}))
                engine._road('save', str(path), '--by', 'owner')

            def turn(channel, key, text):
                return dispatch(engine, channel, 'owner', str(key), text, f'{channel}:{key}')

            listing = turn('telegram', 1, '/list')
            self.assertIn('CSV', listing)
            index = next(line.split('.')[0] for line in listing.splitlines() if 'CSV' in line)
            self.assertIn('CSV', turn('telegram', 2, '/use ' + index))
            self.assertIn('CSV', turn('tui', 3, '/show'))
            preview = turn('tui', 4, '/clarify Только UTF-8')
            self.assertIn('CSV', preview)
            self.assertIn('Фильтр', turn('telegram', 5, '/use Фильтр'))
            self.assertEqual(preview, turn('tui', 4, '/clarify Только UTF-8'))
            confirmation = preview.split('Подтвердите: ')[1]
            result = turn('telegram', 6, confirmation)
            self.assertEqual(result, turn('telegram', 6, confirmation))
            items = {item['outcome']: item for item in engine._road('list')}
            self.assertEqual([note['text'] for note in items['CSV']['instructions']], ['Только UTF-8'])
            self.assertFalse(items['Фильтр'].get('instructions'))


if __name__ == '__main__':
    unittest.main()
