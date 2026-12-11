import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace

from controls import Controls
from codex_model import CodexCancelled


class ControlsTests(unittest.TestCase):
    def test_second_client_can_interrupt_and_deliver_steer(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'chat.db')
            with sqlite3.connect(path) as db:
                db.execute('CREATE TABLE turns (conversation TEXT, channel TEXT, message TEXT, response TEXT)')
            model = SimpleNamespace(personal=True)
            engine = SimpleNamespace(db=path, model=model, progress=lambda _: None)
            first = Controls(engine)
            second = Controls(SimpleNamespace(db=path))
            started = threading.Event()
            calls = []
            def dispatch(engine, channel, conversation, message, text, source):
                calls.append(text)
                if len(calls) == 1:
                    engine.progress('читаю файлы')
                    started.set()
                    self.assertTrue(model.cancel_event.wait(3))
                    raise CodexCancelled()
                return 'готово'
            result = []
            thread = threading.Thread(target=lambda: result.append(first.run('tui', 'owner', '1', 'задача', 'source', dispatch)))
            thread.start()
            self.assertTrue(started.wait(3))
            self.assertIn('читаю файлы', second.command('owner', '/activity'))
            self.assertIn('сохранено', second.command('owner', '/steer важное уточнение'))
            thread.join(3)
            self.assertFalse(thread.is_alive())
            self.assertEqual(result, ['готово'])
            self.assertIn('важное уточнение', calls[1])
            self.assertIn('нет активной', second.command('owner', '/stop'))

    def test_restart_preserves_interrupted_steer_and_deduplicates_turn(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / 'chat.db')
            with sqlite3.connect(path) as db:
                db.execute('CREATE TABLE turns (conversation TEXT, channel TEXT, message TEXT, response TEXT)')
                db.execute("INSERT INTO turns VALUES ('owner','telegram','1',NULL)")
            engine = SimpleNamespace(db=path, model=SimpleNamespace(personal=True))
            manager = Controls(engine)
            with sqlite3.connect(path) as db:
                db.execute("INSERT INTO chat_activity VALUES ('owner','steering','task','reading',0,'remember this')")
            self.assertIn('remember this', manager.command('owner', '/activity'))
            result = manager.run('telegram', 'owner', '1', 'task', 'source', lambda *args: 'уже было')
            self.assertEqual(result, 'уже было')
            self.assertIn('remember this', manager.command('owner', '/activity'))


if __name__ == '__main__':
    unittest.main()
