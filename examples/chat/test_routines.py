import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from chat_commands import quick_reply
from engine import Engine
from routines import overview, panel, road
from telegram import Telegram


class RoutineMenuTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        board = root / 'board'
        (board / 'cards').mkdir(parents=True)
        (board / 'config.json').write_text('{"board_version":1,"requires":"0.16.0","title":"Test","language":"en"}')
        env = patch.dict(os.environ, HOME=tmp.name, USERPROFILE=tmp.name, ROADCTL_WORKSPACE=tmp.name,
                         XDG_STATE_HOME=tmp.name, XDG_CONFIG_HOME=tmp.name,
                         RMJ_ROUTINE_PROFILE='worker model test')
        env.start()
        self.addCleanup(env.stop)
        self.engine = Engine(root / 'chat.db', root, SimpleNamespace(personal=True))

    def menu(self, command):
        return quick_reply(self.engine, 'owner', '/routines ' + command)

    def apply(self, command):
        preview = self.menu(command)
        self.assertIn('/routines confirm ', preview)
        token = preview.rsplit(' ', 1)[1]
        answer = self.menu('confirm ' + token)
        self.assertIn('Сохранено', answer)
        return token

    def test_roundtrip(self):
        self.assertIn('Список пуст', self.menu(''))
        code = self.apply('add 2h Check inventory')
        self.assertIn('устарело', self.menu('confirm ' + code))
        row, = overview(self.engine)['items']
        rid = row['id']
        self.assertFalse(row['enabled'])
        self.assertIn('Check inventory', self.menu('show ' + rid))
        self.assertIn('Только результат проверки', self.menu('on ' + rid))
        self.apply('on ' + rid)
        self.assertFalse(overview(self.engine)['enabled'])
        self.apply('start')
        self.assertTrue(overview(self.engine)['enabled'])
        self.apply('every ' + rid + ' 30m')
        row, = overview(self.engine)['items']
        self.assertEqual(row['every'], '30m')
        self.assertFalse(row['enabled'])
        self.assertFalse(row['approved'])
        self.apply('pause')
        self.assertFalse(overview(self.engine)['enabled'])

    def test_stale_preview_and_restricted_model(self):
        self.apply('add 2h Check inventory')
        rid = overview(self.engine)['items'][0]['id']
        code = self.menu('on ' + rid).rsplit(' ', 1)[1]
        road(self.engine, 'routine', 'edit', rid, '--steps', 'Changed', '--by', 'owner')
        self.assertIn('изменились', self.menu('confirm ' + code))
        self.assertFalse(overview(self.engine)['items'][0]['enabled'])
        self.engine.model.personal = False
        self.assertIn('только в личном', self.menu('start'))

    def test_telegram_owner_buttons_and_cross_channel_confirmation(self):
        bot = Telegram('dummy', 7, self.engine.db, self.engine, self.engine.project)
        self.addCleanup(bot.db.close)
        message = {'chat': {'id': 7, 'type': 'private'}, 'message_id': 3, 'from': {'id': 7},
                   'text': '/routines add 1h Check logs'}
        with patch.object(bot, 'api', return_value={'message_id': 5}) as api:
            bot.ingest([{'update_id': 1, 'message': message}])
            bot.acknowledge()
            payload = api.call_args.args[1]
            callback = payload['reply_markup']['inline_keyboard'][0][0]['callback_data']
            self.assertTrue(callback.startswith('rt:confirm '))
            query = {'message': message, 'from': {'id': 9}, 'data': callback, 'id': 'abc'}
            bot.callback(query)
            self.assertEqual(overview(self.engine)['items'], [])
            self.assertIn('Сохранено', self.menu(callback[3:]))
            query['from']['id'] = 7
            bot.callback(query)
            self.assertIn('устарело', api.call_args.args[1]['text'])
            self.assertEqual(len(overview(self.engine)['items']), 1)
