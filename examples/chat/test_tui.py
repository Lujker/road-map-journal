import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import tui


class TuiTests(unittest.TestCase):
    def test_queue_arm_is_persistent_and_commands_do_not_consume_it(self):
        with tempfile.TemporaryDirectory() as directory:
            engine = SimpleNamespace(db=str(Path(directory) / 'chat.db'))
            with mock.patch('sys.stdout', new_callable=io.StringIO) as output:
                self.assertIsNone(tui.prepare(engine, 'owner', '/queue'))
                self.assertEqual(tui.prepare(engine, 'owner', '/help'), '/help')
                self.assertEqual(tui.prepare(engine, 'owner', 'остановись'), 'остановись')
                self.assertEqual(tui.prepare(engine, 'owner', 'подтверждаю deadbeef'), 'подтверждаю deadbeef')
                self.assertEqual(tui.prepare(engine, 'other', 'other'), 'other')
                self.assertEqual(tui.prepare(engine, 'owner', '  задача  '), '  задача  ')
                self.assertEqual(tui.prepare(engine, 'owner', '/queue next'), 'next')
                self.assertEqual(tui.prepare(engine, 'owner', 'last'), 'last')
            self.assertEqual(output.getvalue().count('Поставлено в очередь'), 2)

    def test_passes_text_verbatim_without_animation_on_pipe(self):
        with mock.patch('builtins.input', side_effect=['  0  ', 'с', '/help', EOFError]), \
             mock.patch.object(tui, 'dispatch', return_value='ответ') as dispatch, \
             mock.patch('sys.stdout', new_callable=io.StringIO) as output:
            tui.run('engine', 'owner')
        self.assertEqual([call.args[4] for call in dispatch.call_args_list], ['  0  ', 'с', '/help'])
        self.assertTrue(all(call.args[5] == 'tui:' + call.args[3] for call in dispatch.call_args_list))
        self.assertEqual(output.getvalue(), 'ответ\n' * 3)

    def test_spinner_clears_after_error(self):
        output = io.StringIO()
        output.isatty = lambda: True
        with mock.patch('builtins.input', side_effect=['hello', EOFError]), \
             mock.patch.object(tui, 'dispatch', side_effect=RuntimeError()), \
             mock.patch('sys.stdout', output):
            tui.run('engine', 'owner')
        self.assertIn('\r\033[KОбработка прервана', output.getvalue())


if __name__ == '__main__':
    unittest.main()
