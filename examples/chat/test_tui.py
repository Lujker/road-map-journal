import io
import unittest
from unittest import mock

import tui


class TuiTests(unittest.TestCase):
    def test_menu_and_direct_messages_use_shared_dispatch(self):
        inputs = ['2', 'о', 'task one', 'у', 'новые детали', 'с', '/help', 'привет', '0']
        with mock.patch('builtins.input', side_effect=inputs), \
             mock.patch.object(tui, 'dispatch', return_value='ответ') as dispatch, \
             mock.patch('sys.stdout', new_callable=io.StringIO) as output:
            tui.run('engine', 'owner')
        calls = dispatch.call_args_list
        self.assertEqual([call.args[4] for call in calls],
                         ['/list', '/use 2', '/use task one', '/clarify новые детали',
                          '/list', '/help', 'привет'])
        self.assertTrue(all(call.args[:3] == ('engine', 'tui', 'owner') for call in calls))
        self.assertTrue(all(call.args[5] == 'tui:' + call.args[3] for call in calls))
        self.assertEqual(len({call.args[3] for call in calls}), len(calls))
        self.assertIn('ответ', output.getvalue())

    def test_eof_during_action_exits(self):
        with mock.patch('builtins.input', side_effect=['о', EOFError]), \
             mock.patch.object(tui, 'dispatch', return_value='список') as dispatch, \
             mock.patch('sys.stdout', new_callable=io.StringIO):
            tui.run('engine', 'owner')
        self.assertEqual(dispatch.call_count, 1)

    def test_error_does_not_close_interface(self):
        with mock.patch('builtins.input', side_effect=['1', '0']), \
             mock.patch.object(tui, 'dispatch', side_effect=[RuntimeError(), 'Поручений пока нет.']), \
             mock.patch('sys.stdout', new_callable=io.StringIO) as output:
            tui.run('engine', 'owner')
        self.assertIn('Обработка прервана', output.getvalue())
        self.assertIn('Поручений пока нет.', output.getvalue())


if __name__ == '__main__':
    unittest.main()
