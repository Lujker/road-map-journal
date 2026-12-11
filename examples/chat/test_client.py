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
        self.addCleanup(self.bot.db.close)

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

    def test_ambiguous_send_never_retries_and_is_reported(self):
        self.bot.ingest([update(1)])
        with mock.patch.object(self.bot, 'api', side_effect=OSError('lost response')):
            self.bot.drain()
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        self.bot.ingest([update(1), update(2)])
        with mock.patch.object(self.bot, 'api', return_value={'message_id': 55}) as api:
            self.bot.drain()
        self.assertEqual(len(self.engine.calls), 1)
        self.assertEqual(self.bot.db.execute('SELECT status FROM telegram_inbox WHERE update_id=1').fetchone()[0], 'unknown')
        self.assertIn('Неизвестен исход доставки ответов: 1', api.call_args.args[1]['text'])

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
                queued['message']['text'] = '/queue next'
                self.bot.ingest([queued])
                self.bot.acknowledge()
                work.result()
            self.bot.drain()
        self.assertEqual(len(sends), 2)
        self.assertEqual(self.bot.db.execute("SELECT COUNT(*) FROM telegram_inbox WHERE status='sent'").fetchone()[0], 2)

    def test_queue_arm_survives_restart_commands_and_duplicate_updates(self):
        def message(number, text):
            value = update(number)
            value['message']['text'] = text
            return value
        arm, help_message, first, second = (message(1, '/queue'), message(2, '/help'),
                                             message(3, 'first'), message(4, '/queue second'))
        self.bot.ingest([arm, arm, help_message])
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        self.bot.ingest([arm, first, first, second])
        with mock.patch.object(self.bot, 'api', return_value={'message_id': 55}) as api:
            self.bot.drain()
        self.assertEqual([call[3] for call in self.engine.calls], ['first', 'second'])
        self.assertEqual([call[2] for call in self.engine.calls], ['103', '104'])
        sends = [call.args[1]['text'] for call in api.call_args_list if call.args[0] == 'sendMessage']
        self.assertTrue(any('Следующее обычное' in text for text in sends))
        self.assertEqual(sum('Поставлено в очередь' in text for text in sends), 2)

    def test_second_poller_cannot_bind_or_drain(self):
        with open(self.path + '.telegram.lock', 'a') as lock:
            client.fcntl.flock(lock, client.fcntl.LOCK_EX | client.fcntl.LOCK_NB)
            with mock.patch.object(self.bot, 'api') as api:
                with self.assertRaisesRegex(RuntimeError, 'already running'):
                    self.bot.poll()
                api.assert_not_called()


if __name__ == '__main__':
    unittest.main()
