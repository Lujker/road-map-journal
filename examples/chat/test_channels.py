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

    def handle(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        return 'handled'


class DispatchTest(unittest.TestCase):
    def test_help_profile_and_usage_skip_model(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = ConversationEngine(Path(directory) / 'chat.db', directory, None)
            for name, expected in [('/who', 'effort'), ('/usage', 'пока нет'), ('/help', '/activity'), ('/typo', '/help')]:
                self.assertIn(expected, dispatch(engine, 'tui', 'owner', '1', name, 'source'))

    def test_only_exact_confirmations_request_command_format(self):
        for text, options in [
            (' Подтверждаю 1a2b3c4d ', {'commands': True}),
            ('CONFIRM ABCDEF01', {'commands': True}),
            ('confirm abcdef0', {}),
            ('confirm abcdef01 later', {}),
            ('обычное сообщение', {}),
        ]:
            with self.subTest(text=text):
                engine = Engine(None)
                args = ('telegram', 'owner', '1', text, 'source')
                self.assertEqual(dispatch(engine, *args), 'handled')
                self.assertEqual(engine.calls, [(args, options)])

    def test_removed_commands_are_not_dispatched(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = Engine(str(Path(directory) / 'chat.db'))
            for command in ('/queue', '/queue next', '/new', '/use 1', '/list', '/show', '/clarify text'):
                self.assertIn('Неизвестная команда', dispatch(engine, 'tui', 'owner', '1', command, 'source'))
            self.assertFalse(engine.calls)



if __name__ == '__main__':
    unittest.main()
