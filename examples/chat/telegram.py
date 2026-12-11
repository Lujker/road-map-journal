"""Telegram adapter for a private owner chat."""
import fcntl
import json
import os
import re
import sqlite3
import subprocess
import sys
import urllib.error
import urllib.request

from channels import dispatch


MENU = {
    'Мои поручения': '/list',
    'Новое поручение': '/new',
    'Открытое поручение': '/show',
    'Уточнить': '/clarify',
    'Справка': '/help',
}


def keyboard(response):
    rows = [['Мои поручения', 'Новое поручение'], ['Открытое поручение', 'Уточнить'], ['Справка']]
    confirmation = re.search(r'\nПодтвердите: (подтверждаю [0-9a-f]{8})$', response)
    if confirmation:
        rows.insert(0, [confirmation.group(1)])
    return {'keyboard': rows, 'resize_keyboard': True}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Telegram:
    def __init__(self, token, owner, db, engine, project, conversation='owner'):
        self.token, self.owner, self.engine, self.conversation = token, owner, engine, conversation
        self.db_path, self.project = os.path.realpath(db), os.path.realpath(project)
        self.db = sqlite3.connect(db)
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS telegram_binding (id INTEGER PRIMARY KEY CHECK(id=1), bot INTEGER NOT NULL, owner INTEGER NOT NULL, project TEXT NOT NULL, conversation TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS telegram_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS telegram_inbox (
                update_id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, text TEXT NOT NULL,
                response TEXT, status TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS telegram_source ON telegram_inbox(chat_id, message_id);
        ''')

    def api(self, method, data):
        request = urllib.request.Request(
            f'https://api.telegram.org/bot{self.token}/{method}',
            json.dumps(data).encode(), {'Content-Type': 'application/json'})
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=40) as response:
            result = json.load(response)
        if not result.get('ok'):
            raise RuntimeError('Telegram API request failed')
        return result['result']

    def ingest(self, updates):
        for update in sorted(updates, key=lambda u: u['update_id']):
            update_id = update['update_id']
            message = update.get('message', {})
            chat = message.get('chat', {})
            sender = message.get('from', {})
            with self.db:
                if (chat.get('type') == 'private' and chat.get('id') == self.owner
                        and sender.get('id') == self.owner and isinstance(message.get('message_id'), int)
                        and isinstance(message.get('text'), str)):
                    self.db.execute('INSERT OR IGNORE INTO telegram_inbox VALUES (?, ?, ?, ?, NULL, ?)',
                                    (update_id, chat['id'], message['message_id'], message['text'], 'queued'))
                self.db.execute('''INSERT INTO telegram_meta VALUES ('offset', ?)
                    ON CONFLICT(key) DO UPDATE SET value = max(value, excluded.value)''', (update_id + 1,))

    def drain(self):
        rows = self.db.execute("SELECT update_id, chat_id, message_id, text, response, status FROM telegram_inbox "
                               "WHERE status IN ('queued', 'ready') ORDER BY update_id").fetchall()
        for update_id, chat_id, message_id, text, response, status in rows:
            if status == 'queued':
                command = MENU.get(text, text)
                if text.isascii() and text.isdecimal():
                    command = '/use ' + text
                response = handle_turn(self.engine, 'telegram', self.conversation, str(message_id),
                                       command, f'telegram:{chat_id}:{message_id}')
                with self.db:
                    self.db.execute("UPDATE telegram_inbox SET response=?, status='ready' WHERE update_id=?",
                                    (response, update_id))
            unknown = self.db.execute("SELECT count(*) FROM telegram_inbox WHERE status='unknown'").fetchone()[0]
            if unknown:
                response = f'Неизвестен исход доставки ответов: {unknown}. Проверьте status в терминале.\n\n' + response
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status='sending' WHERE update_id=?", (update_id,))
            try:
                self.api('sendMessage', {
                    'chat_id': chat_id, 'text': response,
                    'reply_markup': keyboard(response),
                })
            except Exception:
                with self.db:
                    self.db.execute("UPDATE telegram_inbox SET status='unknown' WHERE update_id=?", (update_id,))
                print(f'Telegram delivery {update_id}: outcome unknown', file=sys.stderr)
                continue
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status='sent' WHERE update_id=?", (update_id,))

    def bind(self):
        bot = self.api('getMe', {})['id']
        identity = (bot, self.owner, self.project, self.conversation)
        with self.db:
            row = self.db.execute('SELECT bot, owner, project, conversation FROM telegram_binding WHERE id=1').fetchone()
            if row is not None and row != identity:
                raise RuntimeError('Telegram database identity mismatch')
            self.db.execute('INSERT OR IGNORE INTO telegram_binding VALUES (1, ?, ?, ?, ?)', identity)
            # A crash while sending cannot establish whether Telegram received the reply.
            self.db.execute("UPDATE telegram_inbox SET status='unknown' WHERE status='sending'")

    def poll(self):
        with open(self.db_path + '.telegram.lock', 'a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError('Telegram adapter already running') from None
            self.bind()
            while True:
                self.drain()
                row = self.db.execute("SELECT value FROM telegram_meta WHERE key='offset'").fetchone()
                updates = self.api('getUpdates', {'offset': row[0] if row else 0, 'timeout': 30,
                                                  'allowed_updates': ['message']})
                self.ingest(updates)


def handle_turn(engine, *args):
    try:
        return dispatch(engine, *args)
    except (sqlite3.Error, OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError):
        return 'Обработка прервана. Сверьте состояние поручения перед повтором.'


def run(engine, conversation):
    token = os.environ.get('TELEGRAM_BOT_TOKEN')
    owner = os.environ.get('TELEGRAM_OWNER_ID', '')
    if not token or not owner.isdecimal() or int(owner) <= 0:
        raise ValueError('Telegram requires a bot token and a positive owner ID.')
    Telegram(token, int(owner), engine.db, engine, engine.project, conversation).poll()
