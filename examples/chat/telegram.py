"""Telegram adapter for a private owner chat."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import html
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import threading
import urllib.error
import urllib.request

from channels import dispatch


def render_response(text):
    def inline(value):
        parts = re.split(r'(`[^`\n]+`|\*\*[^*\n]+\*\*)', value)
        return ''.join('<code>' + html.escape(part[1:-1]) + '</code>' if part.startswith('`') and part.endswith('`')
                       else '<b>' + html.escape(part[2:-2]) + '</b>' if part.startswith('**') and part.endswith('**')
                       else html.escape(part) for part in parts)
    parts = re.split(r'(```[^\n]*\n[\s\S]*?```)', text)
    rendered = []
    for part in parts:
        if part.startswith('```') and part.endswith('```') and '\n' in part:
            rendered.append('<pre>' + html.escape(part.split('\n', 1)[1][:-3]) + '</pre>')
            continue
        lines = []
        for line in part.split('\n'):
            heading = re.match(r'^#{1,6}\s+(.+)$', line)
            if heading:
                lines.append('<b>' + html.escape(heading.group(1)) + '</b>')
            else:
                line = re.sub(r'^\s*[-*]\s+', '• ', line)
                lines.append(inline(line))
        rendered.append('\n'.join(lines))
    return '💬 <b>Ответ</b>\n\n' + ''.join(rendered)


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
        columns = {row[1] for row in self.db.execute('PRAGMA table_info(telegram_inbox)')}
        if 'status_message' not in columns:
            self.db.execute('ALTER TABLE telegram_inbox ADD COLUMN status_message INTEGER')
            self.db.commit()

    def api(self, method, data):
        request = urllib.request.Request(
            f'https://api.telegram.org/bot{self.token}/{method}',
            json.dumps(data).encode(), {'Content-Type': 'application/json'})
        try:
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=10 if method == 'editMessageText' else 40) as response:
                result = json.load(response)
        except urllib.error.HTTPError as exc:
            if method == 'editMessageText' and exc.code == 400:
                try:
                    detail = json.load(exc).get('description', '')
                except (ValueError, OSError):
                    detail = ''
                if 'message is not modified' in detail.lower():
                    return True
            raise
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
                    self.db.execute('INSERT OR IGNORE INTO telegram_inbox (update_id, chat_id, message_id, text, response, status) VALUES (?, ?, ?, ?, NULL, ?)',
                                    (update_id, chat['id'], message['message_id'], message['text'], 'queued'))
                self.db.execute('''INSERT INTO telegram_meta VALUES ('offset', ?)
                    ON CONFLICT(key) DO UPDATE SET value = max(value, excluded.value)''', (update_id + 1,))

    def acknowledge(self):
        rows = self.db.execute("SELECT update_id, chat_id, status FROM telegram_inbox "
                               "WHERE status IN ('queued', 'ready') AND status_message IS NULL ORDER BY update_id").fetchall()
        for update_id, chat_id, status in rows:
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status='sending' WHERE update_id=?", (update_id,))
            try:
                result = self.api('sendMessage', {
                    'chat_id': chat_id, 'text': self._status('Принято', 0), 'parse_mode': 'HTML',
                })
                status_message = result['message_id']
                if not isinstance(status_message, int):
                    raise ValueError('missing message ID')
            except Exception:
                with self.db:
                    self.db.execute("UPDATE telegram_inbox SET status='unknown' WHERE update_id=?", (update_id,))
                print(f'Telegram delivery {update_id}: outcome unknown', file=sys.stderr)
                continue
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status=?, status_message=? WHERE update_id=?",
                                (status, status_message, update_id))

    def drain(self, *, acknowledge=True):
        if acknowledge:
            self.acknowledge()
        rows = self.db.execute("SELECT update_id, chat_id, message_id, text, response, status, status_message FROM telegram_inbox "
                               "WHERE status IN ('queued', 'ready') AND status_message IS NOT NULL ORDER BY update_id").fetchall()
        for update_id, chat_id, message_id, text, response, status, status_message in rows:
            started = time.monotonic()
            if status == 'queued':
                stop = threading.Event()
                changed = threading.Event()
                stage = ['Обработка']
                def progress(label):
                    stage[0] = str(label)
                    changed.set()
                def refresh():
                    while not stop.wait(1):
                        if changed.is_set() or int(time.monotonic() - started) % 4 == 0:
                            changed.clear()
                            try:
                                self.api('editMessageText', {'chat_id': chat_id, 'message_id': status_message,
                                         'text': self._status(stage[0], int(time.monotonic() - started)),
                                         'parse_mode': 'HTML'})
                            except Exception:
                                pass
                thread = threading.Thread(target=refresh, daemon=True)
                thread.start()
                previous = getattr(self.engine, 'progress', None)
                had_progress = hasattr(self.engine, 'progress')
                self.engine.progress = progress
                try:
                    response = handle_turn(self.engine, 'telegram', self.conversation, str(message_id),
                                           text, f'telegram:{chat_id}:{message_id}')
                finally:
                    stop.set()
                    thread.join()
                    if had_progress:
                        self.engine.progress = previous
                    else:
                        del self.engine.progress
                with self.db:
                    self.db.execute("UPDATE telegram_inbox SET response=?, status='ready' WHERE update_id=?",
                                    (response, update_id))
            unknown = self.db.execute("SELECT count(*) FROM telegram_inbox WHERE status='unknown'").fetchone()[0]
            if unknown:
                response = f'Неизвестен исход доставки ответов: {unknown}. Проверьте status в терминале.\n\n' + response
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status='sending' WHERE update_id=?", (update_id,))
            try:
                self.api('editMessageText', {'chat_id': chat_id, 'message_id': status_message,
                         'text': render_response(response), 'parse_mode': 'HTML'})
            except Exception:
                with self.db:
                    self.db.execute("UPDATE telegram_inbox SET status='ready' WHERE update_id=?", (update_id,))
                print(f'Telegram delivery {update_id}: edit will be retried', file=sys.stderr)
                continue
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status='sent' WHERE update_id=?", (update_id,))

    @staticmethod
    def _status(stage, seconds):
        return f'⏳ <b>Обработка</b>\n{html.escape(stage)} · {seconds} с'

    def bind(self):
        bot = self.api('getMe', {})['id']
        identity = (bot, self.owner, self.project, self.conversation)
        with self.db:
            row = self.db.execute('SELECT bot, owner, project, conversation FROM telegram_binding WHERE id=1').fetchone()
            if row is not None and row != identity:
                raise RuntimeError('Telegram database identity mismatch')
            self.db.execute('INSERT OR IGNORE INTO telegram_binding VALUES (1, ?, ?, ?, ?)', identity)
            # Initial sends have no ID; final edits can safely be repeated.
            self.db.execute("UPDATE telegram_inbox SET status='ready' WHERE status='sending' AND status_message IS NOT NULL AND response IS NOT NULL")
            self.db.execute("UPDATE telegram_inbox SET status='unknown' WHERE status='sending'")

    def poll(self):
        with open(self.db_path + '.telegram.lock', 'a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError('Telegram adapter already running') from None
            self.bind()
            with ThreadPoolExecutor(max_workers=1) as pool:
                work = None
                while True:
                    self.acknowledge()
                    if work is not None and work.done():
                        work.result()
                        work = None
                    if work is None and self.db.execute(
                            "SELECT 1 FROM telegram_inbox WHERE status IN ('queued','ready') AND status_message IS NOT NULL LIMIT 1").fetchone():
                        work = pool.submit(self._drain_pending)
                    row = self.db.execute("SELECT value FROM telegram_meta WHERE key='offset'").fetchone()
                    updates = self.api('getUpdates', {'offset': row[0] if row else 0, 'timeout': 2 if work is not None else 30,
                                                      'allowed_updates': ['message']})
                    self.ingest(updates)

    def _drain_pending(self):
        worker = Telegram(self.token, self.owner, self.db_path, self.engine, self.project, self.conversation)
        try:
            worker.drain(acknowledge=False)
        finally:
            worker.db.close()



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
