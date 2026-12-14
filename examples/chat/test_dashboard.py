import json
import sqlite3
from contextlib import closing
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from dashboard import cells, palette, snapshot, wrap


class DashboardTests(unittest.TestCase):
    def test_wrap_and_cursor_width(self):
        self.assertEqual(wrap('привет мир', 4), ['прив', 'ет м', 'ир'])
        self.assertEqual(wrap('а界б', 3), ['а界', 'б'])
        self.assertEqual(cells('а界'), 3)

    def test_palette_respects_no_color_and_terminal_fallback(self):
        class Terminal:
            A_BOLD, A_REVERSE = 1, 2
            COLOR_CYAN, COLOR_GREEN, COLOR_BLUE, COLOR_MAGENTA, COLOR_RED = range(5)
            error = RuntimeError

            def has_colors(self):
                return True

            def start_color(self):
                pass

            def use_default_colors(self):
                pass

            def init_pair(self, number, color, background):
                self.assert_background = background

            def color_pair(self, number):
                return number << 4

        terminal = Terminal()
        with patch.dict('os.environ', {}, clear=True):
            styles = palette(terminal)
            self.assertNotEqual(styles['title'], terminal.A_BOLD)
            self.assertEqual(terminal.assert_background, -1)
            terminal.use_default_colors = lambda: (_ for _ in ()).throw(RuntimeError())
            self.assertEqual(palette(terminal)['title'], terminal.A_BOLD)
        with patch.dict('os.environ', {'NO_COLOR': ''}):
            self.assertEqual(palette(terminal)['title'], terminal.A_BOLD)

    def test_shared_history_and_telegram_freshness(self):
        with tempfile.TemporaryDirectory() as folder:
            engine = SimpleNamespace(db=str(Path(folder) / 'chat.db'), project=folder)
            with closing(sqlite3.connect(engine.db)) as db, db:
                db.executescript('''CREATE TABLE turns (conversation,channel,input,response);
                    CREATE TABLE chat_activity (conversation,state,progress,started);
                    CREATE TABLE chat_context (conversation,project);
                    INSERT INTO turns VALUES ('owner','telegram','hello','world');
                    INSERT INTO turns VALUES ('other','tui','private','hidden');
                    INSERT INTO chat_context VALUES ('owner','my-project');''')
            path = Path(engine.db + '.telegram-health.json')
            path.write_text(json.dumps({'state': 'online', 'last_poll': 100, 'unknown': 1, 'pending': 2}))
            turns, _, project, health = snapshot(engine, 'owner', now=250)
            self.assertEqual(turns, [('telegram', 'hello', 'world')])
            self.assertEqual(project, 'my-project')
            self.assertIn('в сети', health)
            self.assertIn('нет свежего', snapshot(engine, 'owner', now=251)[3])
            path.write_text('{')
            self.assertEqual(snapshot(engine, 'owner', now=251)[3], 'неизвестно')
