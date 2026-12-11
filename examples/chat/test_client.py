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
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        self.addCleanup(self.bot.db.close)

    def test_owner_only_durable_offset_and_redelivery(self):
        self.bot.ingest([update(1, sender=8), update(2, chat=8), update(3, kind='group'), update(4)])
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        with mock.patch.object(self.bot, 'api', return_value={}) as api:
            self.bot.drain()
            duplicate = update(5)
            duplicate['message']['message_id'] = 104
            self.bot.ingest([update(4), duplicate])
            self.bot.drain()
        self.assertEqual(self.engine.calls, [('telegram', 'owner', '104', 'hello', 'telegram:7:104')])
        sends = [call for call in api.call_args_list if call.args[0] == 'sendMessage']
        self.assertEqual(len(sends), 1)
        method, payload = sends[0].args
        self.assertEqual((method, payload['chat_id'], payload['text']), ('sendMessage', 7, 'reply'))
        self.assertEqual(payload['reply_markup'], {'remove_keyboard': True})
        self.assertEqual(self.bot.db.execute("SELECT value FROM telegram_meta WHERE key='offset'").fetchone()[0], 6)

    def test_text_passes_unchanged_and_typing_failure_does_not_block_reply(self):
        message = update(1)
        message['message']['text'] = '  12  '
        self.bot.ingest([message])
        preview = 'Проверьте поручение.\nПодтвердите: подтверждаю deadbeef'
        def api_call(method, payload):
            if method == 'sendChatAction':
                raise OSError('typing unavailable')
            return {}
        with mock.patch.object(client, 'dispatch', return_value=preview) as dispatch, \
                mock.patch.object(self.bot, 'api', side_effect=api_call) as api:
            self.bot.drain()
        self.assertEqual(dispatch.call_args.args[4], '  12  ')
        self.assertTrue(any(call.args[0] == 'sendChatAction' for call in api.call_args_list))
        self.assertTrue(any(call.args[0] == 'sendMessage' for call in api.call_args_list))

    def test_typing_refreshes_during_slow_processing(self):
        self.bot.ingest([update(1)])
        refreshed = threading.Event()
        actions = []
        def api_call(method, payload):
            if method == 'sendChatAction':
                actions.append(method)
                if len(actions) == 2:
                    refreshed.set()
            return {}
        def slow_dispatch(*args):
            self.assertTrue(refreshed.wait(6))
            return 'reply'
        with mock.patch.object(client, 'dispatch', side_effect=slow_dispatch), \
             mock.patch.object(self.bot, 'api', side_effect=api_call):
            self.bot.drain()
        self.assertEqual(len(actions), 2)

    def test_ambiguous_send_never_retries_and_is_reported(self):
        self.bot.ingest([update(1)])
        with mock.patch.object(self.bot, 'api', side_effect=OSError('lost response')):
            self.bot.drain()
        self.bot.db.close()
        self.bot = client.Telegram('secret', 7, self.path, self.engine, self.tmp.name)
        self.bot.ingest([update(1), update(2)])
        with mock.patch.object(self.bot, 'api', return_value={}) as api:
            self.bot.drain()
        self.assertEqual(len(self.engine.calls), 2)
        self.assertEqual(self.bot.db.execute('SELECT status FROM telegram_inbox WHERE update_id=1').fetchone()[0], 'unknown')
        self.assertIn('Неизвестен исход доставки ответов: 1', api.call_args.args[1]['text'])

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

    def test_second_poller_cannot_bind_or_drain(self):
        with open(self.path + '.telegram.lock', 'a') as lock:
            client.fcntl.flock(lock, client.fcntl.LOCK_EX | client.fcntl.LOCK_NB)
            with mock.patch.object(self.bot, 'api') as api:
                with self.assertRaisesRegex(RuntimeError, 'already running'):
                    self.bot.poll()
                api.assert_not_called()


if __name__ == '__main__':
    unittest.main()
