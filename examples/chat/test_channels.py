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
        self.calls.append(args)
        return 'handled'


class DispatchTest(unittest.TestCase):
    def test_help_profile_and_usage_skip_model(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = ConversationEngine(Path(directory) / 'chat.db', directory, None)
            for name, expected in [('/who', 'effort'), ('/usage', 'пока нет'), ('/help', '/activity'), ('/typo', '/help')]:
                self.assertIn(expected, dispatch(engine, 'tui', 'owner', '1', name, 'source'))

    def test_confirmation_enables_commands_and_preserves_text(self):
        class RecordingEngine(Engine):
            def handle(self, *args, **kwargs):
                self.calls.append((args, kwargs))
                return 'handled'

        engine = RecordingEngine('unused')
        text = '  CONFIRM Ab12Cd34  '
        self.assertEqual('handled', dispatch(engine, 'tui', 'owner', '1', text, 'source'))
        self.assertEqual(
            [(('tui', 'owner', '1', text, 'source'), {'commands': True})],
            engine.calls,
        )

    def test_removed_commands_are_not_dispatched(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = Engine(str(Path(directory) / 'chat.db'))
            for command in ('/queue', '/queue next', '/new', '/use 1', '/list', '/show', '/clarify text'):
                self.assertIn('Неизвестная команда', dispatch(engine, 'tui', 'owner', '1', command, 'source'))
            self.assertFalse(engine.calls)



if __name__ == '__main__':
    unittest.main()
