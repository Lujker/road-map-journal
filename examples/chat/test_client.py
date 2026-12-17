import pathlib
import tempfile
import threading
import unittest
from unittest import mock

import telegram as client


class Engine:
    def __init__(self):
        self.calls = []

    def handle(self, *args):
        self.calls.append(args)
        return 'reply'


def update(number, sender=7, chat=7, kind='private'):
    return {'update_id': number, 'message': {'from': {'id': sender},
            'chat': {'id': chat, 'type': kind}, 'message_id': number + 100, 'text': 'hello'}}


class TelegramTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = str(pathlib.Path(self.tmp.name) / 'chat.db')
        self.engine = Engine()
        self.engine.db = self.path
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        self.addCleanup(lambda: self.bot.db.close())

    def test_tasks_only_from_direct_owner_once(self):
        self.engine.task_reply = mock.Mock(return_value='Список')
        messages = [update(1, sender=8), update(2, kind='group'), update(3)]
        for message in messages:
            message['message']['text'] = '/tasks добавить Сверка'
        self.bot.ingest(messages + [messages[-1]])
        self.engine.task_reply.assert_called_once_with('owner', '/tasks добавить Сверка', 'telegram')
        self.assertFalse(self.engine.calls)

    def test_owner_only_durable_offset_and_redelivery(self):
        self.bot.ingest([update(1, sender=8), update(2, chat=8), update(3, kind='group'), update(4)])
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        with mock.patch.object(self.bot, 'api', return_value={'message_id': 55}) as api:
            self.bot.drain()
            duplicate = update(5)
            duplicate['message']['message_id'] = 104
            self.bot.ingest([update(4), duplicate])
            self.bot.drain()
        self.assertEqual(self.engine.calls, [('telegram', 'owner', '104', 'hello', 'telegram:7:104')])
        sends = [call for call in api.call_args_list if call.args[0] == 'sendMessage']
        self.assertEqual(len(sends), 1)
        method, payload = sends[0].args
        self.assertEqual((method, payload['chat_id']), ('sendMessage', 7))
        self.assertIn('Принято', payload['text'])
        final = [call.args[1] for call in api.call_args_list if call.args[0] == 'editMessageText'][-1]
        self.assertEqual((final['message_id'], final['text']), (55, '💬 <b>Ответ</b>\n\nreply'))
        self.assertNotIn('reply_markup', payload)
        self.assertEqual(self.bot.db.execute("SELECT value FROM telegram_meta WHERE key='offset'").fetchone()[0], 6)

    def test_progress_refresh_and_safe_html(self):
        message = update(1)
        self.bot.db.execute("INSERT INTO telegram_meta VALUES ('mode', 2)")
        message['message']['text'] = '  12  '
        self.bot.ingest([message])
        refreshed = threading.Event()
        original = lambda label: None
        self.engine.progress = original
        def api_call(method, payload):
            if method == 'sendMessage':
                return {'message_id': 55}
            if '&lt;stage&gt;' in payload['text']:
                refreshed.set()
            return {}
        def slow_dispatch(*args):
            self.engine.progress('<stage>')
            self.assertTrue(refreshed.wait(3))
            return '<reply> & text'
        with mock.patch.object(client, 'dispatch', side_effect=slow_dispatch) as dispatch, \
             mock.patch.object(self.bot, 'api', side_effect=api_call) as api:
            self.bot.drain()
        self.assertEqual(dispatch.call_args.args[4], '  12  ')
        self.assertIs(self.engine.progress, original)
        edits = [call.args[1] for call in api.call_args_list if call.args[0] == 'editMessageText']
        self.assertTrue(all(edit['message_id'] == 55 for edit in edits))
        self.assertEqual(edits[-1]['text'], '💬 <b>Ответ</b>\n\n&lt;reply&gt; &amp; text')

    def test_lost_ack_does_not_block_execution_or_replay_final_send(self):
        self.bot.ingest([update(1)])
        with mock.patch.object(self.bot, 'api', side_effect=OSError('lost response')):
            self.bot.drain()
            self.assertEqual(len(self.engine.calls), 1)
            self.bot.drain()
        self.bot.ingest([update(1), update(2)])
        with mock.patch.object(self.bot, 'api', return_value={'message_id': 55}) as api:
            self.bot.drain()
        self.assertEqual(len(self.engine.calls), 2)
        self.assertEqual(self.bot.db.execute('SELECT status FROM telegram_inbox WHERE update_id=1').fetchone()[0], 'unknown')
        self.assertIn('Неизвестен исход доставки ответов: 1', api.call_args.args[1]['text'])

    def test_network_backoff_and_heartbeat(self):
        import json
        states = []
        path = pathlib.Path(self.path + '.telegram-health.json')
        def check(delay):
            states.append((delay, json.loads(path.read_text())['state']))
        with mock.patch.object(self.bot, 'api', side_effect=[OSError(), OSError(), {'id':42}, {}, [], KeyboardInterrupt]), \
             mock.patch.object(client.time, 'sleep', side_effect=check), self.assertRaises(KeyboardInterrupt):
            self.bot.poll()
        self.assertEqual(states, [(2,'retrying'), (4,'retrying')])
        self.assertEqual(json.loads(path.read_text())['state'], 'online')
        self.assertIsInstance(json.loads(path.read_text())['last_poll'], int)

    def test_restart_resumes_existing_status_message(self):
        self.bot.ingest([update(1)])
        with self.bot.db:
            self.bot.db.execute("UPDATE telegram_inbox SET status_message=55")
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        with mock.patch.object(self.bot, 'api', return_value={}) as api:
            self.bot.drain()
        self.assertEqual([call.args[0] for call in api.call_args_list], ['editMessageText'])
        self.assertEqual(api.call_args.args[1]['message_id'], 55)
        self.assertEqual(self.bot.db.execute('SELECT status FROM telegram_inbox').fetchone()[0], 'sent')

    def test_safe_markdown_formatting(self):
        formatted = client.render_response('# Title <x>\n- **bold** and `a<b`\n```python\n<b>&\n```\nподтверждаю deadbeef')
        self.assertIn('<b>Title &lt;x&gt;</b>', formatted)
        self.assertIn('• <b>bold</b> and <code>a&lt;b</code>', formatted)
        self.assertIn('<pre>&lt;b&gt;&amp;\n</pre>', formatted)
        self.assertIn('подтверждаю deadbeef', formatted)

    def test_registers_owner_menu_on_every_start(self):
        with mock.patch.object(self.bot, 'api', return_value={'id': 42}) as api:
            self.bot.bind()
            self.bot.bind()
        registrations = [c.args[1] for c in api.call_args_list if c.args[0] == 'setMyCommands']
        self.assertEqual(len(registrations), 2)
        self.assertEqual(registrations[0], registrations[1])
        self.assertEqual(registrations[0]['scope'], {'type': 'chat', 'chat_id': 7})
        self.assertIn('usage', {c['command'] for c in registrations[0]['commands']})

    def test_help_replies_once_without_model_or_worker(self):
        message = update(1)
        message['message']['text'] = '/help'
        with mock.patch.object(self.bot, 'api', return_value={'message_id': 9}) as api:
            self.bot.ingest([message, message])
            self.bot.acknowledge()
            self.bot.drain()
        self.assertEqual(len(api.call_args_list), 1)
        self.assertIn('/usage', api.call_args.args[1]['text'])
        self.assertFalse(self.engine.calls)

    def test_owner_buttons_and_silent_response(self):
        query = {'id': '1', 'from': {'id': 8}, 'data': 'mode:0',
                 'message': {'chat': {'type': 'private', 'id': 7}}}
        with mock.patch.object(self.bot, 'api', return_value={'message_id': 3}) as api:
            self.bot.callback(query)
            api.assert_not_called()
            query['from']['id'] = 7
            self.bot.callback(query)
            self.bot.ingest([update(2)])
            self.bot.drain()
            self.bot.acknowledge()
            self.assertEqual([x.args[0] for x in api.call_args_list], ['answerCallbackQuery', 'sendMessage'])
            self.assertTrue(api.call_args.args[1]['disable_notification'])
            self.assertIn('reply', api.call_args.args[1]['text'])

    def test_non_owner_media_rejected_before_fetch(self):
        data = update(3, sender=9)
        del data['message']['text']
        data['message']['voice'] = {'file_id': 'file'}
        self.bot.ingest([data])
        self.assertEqual(self.bot.db.execute('SELECT count(*) FROM telegram_inbox').fetchone()[0], 0)

    def test_health_and_credentials(self):
        from health_check import check
        import os
        import time
        import types
        now = int(time.time())
        self.assertEqual(check(self.path, now), 1)
        self.bot.health('online')
        self.assertEqual(check(self.path, now+1), 0)
        self.assertEqual(check(self.path, now+152), 1)
        self.bot.health('retrying')
        self.assertEqual(check(self.path, now+1), 1)
        directory = pathlib.Path(self.tmp.name)
        (directory/'token').write_text('123:token')
        (directory/'owner').write_text('7')
        with mock.patch.dict(os.environ, {'CREDENTIALS_DIRECTORY': str(directory)}), mock.patch.object(client, 'Telegram') as adapter:
            client.run(types.SimpleNamespace(db=self.path, project='x'), 'owner')
            self.assertEqual(adapter.call_args.args[:2], ('123:token', 7))
            self.assertNotIn('CREDENTIALS_DIRECTORY', os.environ)

    def test_media_reaches_personal_agent_once(self):
        from types import SimpleNamespace
        self.engine.model = SimpleNamespace(personal=True)
        data = update(4)
        del data['message']['text']
        data['message']['photo'] = [{'file_id': 'file'}]
        self.bot.ingest([data, data])
        with mock.patch.object(client, 'attachment_text', return_value='photo path') as fetch, \
             mock.patch.object(self.bot, 'api', return_value={'message_id': 3}), \
             mock.patch.object(self.bot.controls, 'run', return_value='OK') as run:
            self.bot.drain()
            self.bot.drain()
        fetch.assert_called_once()
        run.assert_called_once()
        self.assertEqual(run.call_args.args[3], 'photo path')

    def test_mobile_links_and_literal_code(self):
        text = f'[доска]({pathlib.Path.home()}/projects/x) [site](https://example.org/a?x=1&y=2) `[x](/tmp/y)`'
        rendered = client.render_response(text)
        self.assertIn('доска (<code>~/projects/x</code>)', rendered)
        self.assertIn('<a href="https://example.org/a?x=1&amp;y=2">site</a>', rendered)
        self.assertIn('<code>[x](/tmp/y)</code>', rendered)
        self.assertNotIn('href=', client.render_response('[x](file:///tmp/private)'))

    def test_final_edit_failure_retries_after_restart(self):
        self.bot.ingest([update(1)])
        def fail_edit(method, payload):
            if method == 'sendMessage':
                return {'message_id': 55}
            raise OSError('lost response')
        with mock.patch.object(self.bot, 'api', side_effect=fail_edit):
            self.bot.drain()
        self.assertEqual(self.bot.db.execute('SELECT status FROM telegram_inbox').fetchone()[0], 'ready')
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        with mock.patch.object(self.bot, 'api', return_value={}) as api:
            self.bot.drain()
        self.assertEqual(api.call_args.args[0], 'editMessageText')
        self.assertEqual(len(self.engine.calls), 1)

    def test_permanent_edit_error_keeps_result_without_replaying(self):
        self.bot.ingest([update(1)])
        error = client.urllib.error.HTTPError('url', 400, 'bad request', {}, None)
        with mock.patch.object(self.bot, 'api', side_effect=[{'message_id': 55}, error]) as api:
            self.bot.drain()
            self.bot.drain()
        self.assertEqual(api.call_count, 2)
        self.assertEqual(self.bot.db.execute('SELECT status,response FROM telegram_inbox').fetchone(), ('unknown', 'reply'))

    def test_restart_recovers_interrupted_final_edit(self):
        self.bot.ingest([update(1)])
        with self.bot.db:
            self.bot.db.execute("UPDATE telegram_inbox SET status='sending', response='reply', status_message=55")
        with mock.patch.object(self.bot, 'api', return_value={'id': 42}):
            self.bot.bind()
        with mock.patch.object(self.bot, 'api', return_value={}) as api:
            self.bot.drain()
        self.assertEqual(api.call_args.args[0], 'editMessageText')
        self.assertEqual(self.bot.db.execute('SELECT status FROM telegram_inbox').fetchone()[0], 'sent')

    def test_message_not_modified_is_success(self):
        import io
        error = client.urllib.error.HTTPError('url', 400, 'bad request', {},
                                               io.BytesIO(b'{"description":"Bad Request: message is not modified"}'))
        with mock.patch('urllib.request.build_opener') as opener:
            opener.return_value.open.side_effect = error
            self.assertTrue(self.bot.api('editMessageText', {}))

    def test_restart_after_crash_during_send(self):
        self.bot.ingest([update(1)])
        with self.bot.db:
            self.bot.db.execute("UPDATE telegram_inbox SET status='sending', response='reply'")
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        with mock.patch.object(self.bot, 'api', return_value={'id': 42}):
            self.bot.bind()
        with mock.patch.object(self.bot, 'api') as api:
            self.bot.drain()
        api.assert_not_called()
        self.assertEqual(self.bot.db.execute('SELECT status FROM telegram_inbox').fetchone()[0], 'unknown')

    def test_binding_rejects_changed_bot_owner_project_or_conversation(self):
        with mock.patch.object(self.bot, 'api', return_value={'id': 42}):
            self.bot.bind()
        for owner, project, conversation, bot in [(8, self.tmp.name, 'owner', 42),
                                                   (7, '/', 'owner', 42),
                                                   (7, self.tmp.name, 'other', 42),
                                                   (7, self.tmp.name, 'owner', 43)]:
            other = client.Telegram('secret', owner, self.path, self.engine, project, conversation)
            with mock.patch.object(other, 'api', return_value={'id': bot}):
                with self.assertRaisesRegex(RuntimeError, 'identity mismatch'):
                    other.bind()
            other.db.close()

    def test_second_request_acknowledged_while_first_is_processing(self):
        started = threading.Event()
        second_ack = threading.Event()
        sends = []
        def slow(*args):
            started.set()
            self.assertTrue(second_ack.wait(5))
            return 'готово'
        def api(adapter, method, data):
            if method == 'sendMessage':
                sends.append(40 + len(sends))
                if len(sends) == 2:
                    second_ack.set()
                return {'message_id': sends[-1]}
            return {}
        from concurrent.futures import ThreadPoolExecutor
        with mock.patch.object(client.Telegram, 'api', api), mock.patch.object(client, 'dispatch', side_effect=slow):
            self.bot.ingest([update(1)])
            self.bot.acknowledge()
            with ThreadPoolExecutor(max_workers=1) as pool:
                work = pool.submit(self.bot._drain_pending)
                self.assertTrue(started.wait(5))
                queued = update(2)
                queued['message']['text'] = 'next'
                self.bot.ingest([queued])
                self.bot.acknowledge()
                work.result()
            self.bot.drain()
        self.assertEqual(len(sends), 2)
        self.assertEqual(self.bot.db.execute("SELECT COUNT(*) FROM telegram_inbox WHERE status='sent'").fetchone()[0], 2)

    def test_manual_queue_command_is_rejected_after_restart(self):
        message = update(1)
        message['message']['text'] = '/queue next'
        self.bot.ingest([message, message])
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        with mock.patch.object(self.bot, 'api', return_value={'message_id': 55}) as api:
            self.bot.drain()
        self.assertFalse(self.engine.calls)
        self.assertIn('Неизвестная команда', api.call_args.args[1]['text'])

    def test_second_poller_cannot_bind_or_drain(self):
        with open(self.path + '.telegram.lock', 'a') as lock:
            client.lock_exclusive(lock, blocking=False)
            with mock.patch.object(self.bot, 'api') as api:
                with self.assertRaisesRegex(RuntimeError, 'already running'):
                    self.bot.poll()
                api.assert_not_called()


if __name__ == '__main__':
    unittest.main()
