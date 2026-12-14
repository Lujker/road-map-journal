import json
import copy
import os
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

from engine import Engine
from codex_model import CodexModel


class EngineTest(unittest.TestCase):
    def test_personal_resume_only_omits_confirmed_native_replies(self):
        class Personal(CodexModel):
            def __init__(self):
                super().__init__(personal=True)
                self.calls = []

            def __call__(self, text, context, native):
                self.calls.append((copy.deepcopy(context), native))
                self.turn_usage.append({'input_tokens': 10, 'cached_input_tokens': 5, 'output_tokens': 1})
                return {'action': 'reply', 'reply': 'answer'}, native or 'native-1'

        model = Personal()
        engine = Engine(self.db, self.tmp.name, model)
        engine._road = lambda *args: []
        with patch.object(engine, '_project_status', return_value='local status'):
            engine.handle('tui', 'owner', '1', 'first', 's:1')
            engine.handle('tui', 'owner', '2', '/status project', 's:2')
            engine.handle('tui', 'owner', '3', 'second', 's:3')
        self.assertEqual([x[2] for x in model.calls[-1][0]['history']], ['/status project'])
        with sqlite3.connect(self.db) as c:
            c.execute("UPDATE session_transitions SET basis='{}' WHERE message='1'")
            c.execute("UPDATE session_transitions SET basis=json_set(basis, '$.usage.input_tokens', null) WHERE message='3'")
        def handoff(connection, conversation, model, native, context, progress, audit):
            self.assertEqual([x[2] for x in context['history']], ['first', '/status project', 'second'])
            return (3, json.dumps({'goal': 'goal'}))
        with patch('engine.prepare', side_effect=handoff):
            engine.handle('tui', 'owner', '4', 'rotate', 's:4')
        self.assertIsNone(model.calls[-1][1])
        self.assertEqual(len(model.calls[-1][0]['history']), 3)
        engine.handle('tui', 'owner', '5', 'next', 's:5')
        self.assertEqual([x[2] for x in model.calls[-1][0]['history']], ['first', '/status project', 'second'])

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = str(Path(self.tmp.name) / 'chat.db')
        self.responses = []
        self.calls = []
        self.road = []
        self.engine = self.make_engine()

    def make_engine(self):
        def model(text, context, native):
            self.calls.append((text, context, native))
            return self.responses.pop(0), 'session-1'
        e = Engine(self.db, self.tmp.name, model)
        def road(*args):
            if args[0] == 'list':
                return []
            self.road.append(args)
            if args[0] == 'save':
                with open(args[1], encoding='utf-8') as f:
                    return {'id': 'a-test', **json.load(f)}
            return {'state': 'saved', 'id': args[1]}
        e._road = road
        return e

    def test_card_followup_reads_last_named_project_after_restart(self):
        with patch.object(self.engine, '_project_status', return_value='По локальной доске road-map-journal:\nВ работе: 2.'):
            self.engine.handle('telegram', 'owner', '1', '/status road-map-journal', 't:1')
        engine = self.make_engine()
        with patch.object(engine, '_card_details', return_value='Пилот возобновления рутин') as show:
            self.responses.extend([{'action': 'card_details', 'card': 'P5.18'}, {'action': 'reply', 'reply': 'Пилот возобновления рутин'}])
            reply = engine.handle('tui', 'owner', '2', 'А можешь поподробнее про P5.18?', 't:2')
            self.assertIn('Пилот', reply)
            show.assert_called_once_with('road-map-journal', 'P5.18')
            engine.handle('tui', 'other', '3', '/card P5.18', 't:3')
            self.assertEqual(show.call_args.args, (None, 'P5.18'))

    def test_named_project_status_and_assignment_status_are_distinct(self):
        with patch.object(self.engine, '_project_status', return_value='сводка') as snapshot:
            for i, query in enumerate(['Какой статус по проекту akv-vpn сейчас?', '/status akv-vpn']):
                if not query.startswith('/'):
                    self.responses.extend([{'action': 'project_status', 'project': 'akv-vpn'}, {'action': 'reply', 'reply': 'сводка'}])
                self.assertEqual(self.engine.handle('telegram', 'owner', str(i), query, str(i)), 'сводка')
                snapshot.assert_called_with('akv-vpn')
            self.responses.append({'action': 'reply', 'reply': 'поручение'})
            self.assertEqual(self.engine.handle('telegram', 'owner', '3', 'Статус поручения?', '3'), 'поручение')
            self.assertEqual(snapshot.call_count, 2)

    def test_cross_channel_confirmation_and_replay(self):
        self.responses.append({'action': 'propose', 'reply': 'Проверьте', 'assignment': {'outcome': 'Результат', 'executor': 'worker', 'completion': 'готово', 'cards': ['P1']}})
        proposal = self.engine.handle('telegram', 'owner', '1', 'Сделай', 'telegram:1')
        self.assertIn('Результат', proposal)
        token = proposal.rsplit(' ', 1)[-1]
        self.engine = self.make_engine()
        result = self.engine.handle('tui', 'owner', '2', 'подтверждаю ' + token, 'tui:2')
        self.assertEqual(json.loads(result)['instruction']['source'], 'telegram:1')
        self.assertEqual(self.engine.handle('tui', 'owner', '2', 'подтверждаю ' + token, 'tui:2'), result)
        self.assertEqual(len(self.road), 1)

    def test_stale_confirmation_and_untrusted_fields(self):
        assignment = {'outcome': 'one', 'executor': 'worker', 'completion': 'done', 'cards': ['P1'], 'id': 'injected', 'instruction': {'text': 'bad', 'source': 'bad'}}
        self.responses.append({'action': 'propose', 'assignment': assignment})
        first = self.engine.handle('tui', 'owner', '1', 'one', 'tui:1').rsplit(' ', 1)[-1]
        self.responses.append({'action': 'propose', 'assignment': dict(assignment, outcome='two')})
        second = self.engine.handle('telegram', 'owner', '2', 'two', 'telegram:2').rsplit(' ', 1)[-1]
        self.assertIn('не совпало', self.engine.handle('tui', 'owner', '3', 'подтверждаю ' + first, 'tui:3'))
        self.assertFalse(self.road)
        saved = json.loads(self.engine.handle('tui', 'owner', '4', 'подтверждаю ' + second, 'tui:4'))
        self.assertNotEqual(saved['id'], 'injected')
        self.assertEqual(saved['instruction'], {'text': 'two', 'source': 'telegram:2'})

    def test_instruction_requires_unambiguous_target(self):
        target = 'a-' + '1' * 32
        self.responses.append({'action': 'propose_instruction', 'assignment_id': target, 'note': 'Новая деталь', 'reply': ''})
        self.assertIn('К какой работе', self.engine.handle('telegram', 'owner', '1', 'Уточни', 'telegram:1'))
        self.responses.append({'action': 'propose_instruction', 'assignment_id': target, 'note': 'Новая деталь', 'reply': ''})
        proposal = self.engine.handle('telegram', 'owner', '2', target, 'telegram:2')
        token = proposal.rsplit(' ', 1)[-1]
        self.engine.handle('tui', 'owner', '3', 'подтверждаю ' + token, 'tui:3')
        self.assertEqual(self.road[-1], ('instruct', target, '--by', 'owner', '--source', 'telegram:2', '--note', 'Новая деталь'))

    def test_workspace_question_grounded_in_records_and_runtime(self):
        path = Path(self.tmp.name) / 'portfolio.md'
        path.write_text('Решение владельца на сегодня')
        self.responses.extend([{'action': 'workspace_read', 'path': path.name}, {'action': 'reply', 'reply': 'Готово'}])
        with patch.dict(os.environ, {'ROADCTL_WORKSPACE': self.tmp.name}):
            self.engine.handle('telegram', 'owner', '1', 'Что записано в portfolio.md?', 's:1')
        context = self.calls[-1][1]
        self.assertEqual(context['reads'][0]['result']['items'][0]['text'], path.read_text())
        self.assertEqual(context['runtime']['workspace'], self.tmp.name)
        self.assertEqual(context['runtime']['channel'], 'telegram')

    def test_four_reads_then_answer_and_reject_write_after_read(self):
        self.responses.extend([{'action': 'list'}] * 4 + [{'action': 'reply', 'reply': 'Готово'}])
        self.assertEqual(self.engine.handle('tui', 'owner', '1', 'Что известно?', 's:1'), 'Готово')
        self.assertEqual(len(self.calls[-1][1]['reads']), 4)
        self.responses.extend([{'action': 'list'}, {'action': 'propose', 'assignment': {}}])
        self.assertIn('отдельным сообщением', self.engine.handle('tui', 'owner', '2', 'Создай', 's:2'))
        self.assertFalse(self.road)

    def test_uncertain_turn_is_not_replayed(self):
        def fail(*args):
            raise RuntimeError('interrupted')
        self.engine.model = fail
        with self.assertRaises(RuntimeError):
            self.engine.handle('tui', 'owner', '1', 'hello', 'tui:1')
        self.assertIn('неизвестен', self.make_engine().handle('tui', 'owner', '1', 'hello', 'tui:1'))
        with self.assertRaises(ValueError):
            self.engine.handle('tui', 'owner', '1', 'different', 'tui:1')


if __name__ == '__main__':
    unittest.main()
