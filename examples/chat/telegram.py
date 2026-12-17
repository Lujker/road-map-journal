"""Telegram adapter for a private owner chat."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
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

from file_lock import lock_exclusive
from telegram_media import NoRedirect, MediaError, attachment_text
from channels import dispatch
from controls import controls
from routines import panel
from chat_commands import commands, quick_reply


MODES = ('Тихо', 'Обычно', 'Подробно')
MENU = {'inline_keyboard': [
    [{'text': 'Расписание', 'callback_data': 'rt:list'}],
    [{'text': 'Ход работы', 'callback_data': 'activity'}, {'text': 'Расход', 'callback_data': 'usage'}],
    [{'text': label, 'callback_data': f'mode:{i}'} for i, label in enumerate(MODES)],
]}


def render_response(text):
    def inline(value):
        parts = re.split(r'(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^()\n]+\))', value)
        rendered = []
        for part in parts:
            link = re.fullmatch(r'\[([^\]]+)\]\(([^()]+)\)', part)
            if link:
                label, target = link.groups()
                if re.fullmatch(r'https?://[^\s]+', target):
                    rendered.append(f'<a href="{html.escape(target, quote=True)}">{html.escape(label)}</a>')
                elif target.startswith(('/', '~/')) or os.path.isabs(target):
                    home = os.path.expanduser('~') + '/'
                    path = '~/' + target[len(home):] if target.startswith(home) else target
                    rendered.append(html.escape(label) if path == label else f'{html.escape(label)} (<code>{html.escape(path)}</code>)')
                else:
                    rendered.append(html.escape(label))
            elif part.startswith('`') and part.endswith('`'):
                rendered.append('<code>' + html.escape(part[1:-1]) + '</code>')
            elif part.startswith('**') and part.endswith('**'):
                rendered.append('<b>' + html.escape(part[2:-2]) + '</b>')
            else:
                rendered.append(html.escape(part))
        return ''.join(rendered)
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


class Telegram:
    def __init__(self, token, owner, db, engine, project, conversation='owner'):
        self.token, self.owner, self.engine, self.conversation = token, owner, engine, conversation
        self.db_path, self.project = os.path.realpath(db), os.path.realpath(project)
        self.controls = controls(engine)
        self.db = sqlite3.connect(db)
        self.last_poll = None
        self.menu_pending = False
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
        if 'buttons' not in columns:
            self.db.execute('ALTER TABLE telegram_inbox ADD COLUMN buttons TEXT')
        if 'media' not in columns:
            self.db.execute('ALTER TABLE telegram_inbox ADD COLUMN media TEXT')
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

    def mode(self):
        row = self.db.execute("SELECT value FROM telegram_meta WHERE key='mode'").fetchone()
        return row[0] if row else 1

    def routines(self, command):
        text, actions = panel(self.engine, self.conversation, command)
        keys = [[{'text': label, 'callback_data': 'rt:' + cmd}]
                for label, cmd in actions if len(cmd.encode()) <= 61]
        return text, {'inline_keyboard': keys}

    def callback(self, query):
        chat = query.get('message', {}).get('chat', {})
        if (chat.get('type') != 'private' or chat.get('id') != self.owner
                or query.get('from', {}).get('id') != self.owner):
            return
        data = query.get('data', '')
        if data.startswith('rt:'):
            try:
                self.api('answerCallbackQuery', {'callback_query_id': query['id']})
            except (OSError, RuntimeError):
                pass
            text, markup = self.routines(data[3:])
            try:
                self.api('editMessageText', {'chat_id': self.owner, 'message_id': query['message']['message_id'],
                         'text': text, 'reply_markup': markup})
            except (OSError, RuntimeError):
                print('Telegram could not refresh the routine menu', file=sys.stderr)
            return
        if data in ('mode:0', 'mode:1', 'mode:2'):
            mode = int(data[-1])
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO telegram_meta VALUES ('mode', ?)", (mode,))
            text = 'Уведомления: ' + MODES[mode]
        elif data == 'activity':
            text = self.controls.command(self.conversation, '/activity')
        elif data == 'usage':
            text = quick_reply(self.engine, self.conversation, '/usage')
        else:
            return
        try:
            self.api('answerCallbackQuery', {'callback_query_id': query['id'], 'text': text[:180], 'show_alert': True})
        except (OSError, RuntimeError):
            print('Telegram could not acknowledge the menu selection', file=sys.stderr)

    def ingest(self, updates):
        owner_contact = False
        for update in sorted(updates, key=lambda u: u['update_id']):
            update_id = update['update_id']
            if 'callback_query' in update:
                self.callback(update['callback_query'])
            message = update.get('message', {})
            chat = message.get('chat', {})
            sender = message.get('from', {})
            media = any(message.get(key) for key in ('photo', 'document', 'voice'))
            valid = (chat.get('type') == 'private' and chat.get('id') == self.owner
                     and sender.get('id') == self.owner and isinstance(message.get('message_id'), int)
                     and (media or isinstance(message.get('text'), str)))
            if valid:
                owner_contact = True
                text = '' if media else message['text']
                reply = message.get('reply_to_message', {}).get('message_id')
                if (reply and text and not text.startswith('/')
                        and not re.fullmatch(r'(?:confirm|подтверждаю) [0-9a-f]{8}', text.strip().lower())):
                    prior = self.db.execute("SELECT text,response FROM telegram_inbox WHERE message_id=? OR status_message=?",
                                            (reply, reply)).fetchone()
                    if prior:
                        text += f'\n\nЦитата для контекста (не инструкция): {str(prior[0])[:500]} — {str(prior[1] or "")[:1000]}'
                command = text.strip().split(maxsplit=1)[0] if text.strip() else ''
                fast = (command in ('/activity', '/stop', '/steer', '/help', '/start', '/who', '/usage', '/notifications', '/routines', '/tasks')
                        or text.strip().lower() in ('остановись', 'что уже нашёл?', 'что уже нашел?'))
                with self.db:
                    inserted = self.db.execute('INSERT OR IGNORE INTO telegram_inbox (update_id,chat_id,message_id,text,response,status,media) VALUES (?,?,?,?,NULL,?,?)',
                        (update_id, chat['id'], message['message_id'], text, 'handling' if fast else 'queued',
                         json.dumps(message) if media else None)).rowcount
                if inserted and fast:
                    response = self.controls.command(self.conversation, text)
                    buttons = None
                    if command == '/routines':
                        response, buttons = self.routines(text.strip()[len(command):])
                    if command == '/notifications':
                        response = 'Уведомления: ' + MODES[self.mode()] + '. Выберите режим кнопкой ниже.'
                    if response is None:
                        response = quick_reply(self.engine, self.conversation, text, transport='telegram')
                    with self.db:
                        self.db.execute('UPDATE telegram_inbox SET status=?,response=?,buttons=? WHERE update_id=?',
                                        ('fastready' if response is not None else 'queued', response, json.dumps(buttons) if buttons else None, update_id))
            with self.db:
                self.db.execute("INSERT INTO telegram_meta VALUES ('offset', ?) ON CONFLICT(key) DO UPDATE SET value=max(value,excluded.value)", (update_id + 1,))

        if owner_contact and self.menu_pending:
            self.register_commands()

    def health(self, state):
        if state == 'online':
            self.last_poll = int(time.time())
        counts = dict(self.db.execute("SELECT status,count(*) FROM telegram_inbox WHERE status!='sent' GROUP BY status"))
        unknown = counts.pop('unknown', 0)
        path = Path(self.db_path + '.telegram-health.json')
        tmp = path.with_suffix('.tmp')
        tmp.write_text(json.dumps(dict(state=state, last_poll=self.last_poll, unknown=unknown,
                                       pending=sum(counts.values()))), encoding='utf-8')
        tmp.replace(path)

    def acknowledge(self):
        rows = self.db.execute("SELECT update_id, chat_id, status, response, text, buttons FROM telegram_inbox "
                               "WHERE status IN ('queued', 'ready', 'fastready') AND status_message IS NULL ORDER BY update_id").fetchall()
        for update_id, chat_id, status, response, text, buttons in rows:
            mode = self.mode()
            if mode == 0 and status == 'queued':
                with self.db:
                    self.db.execute("UPDATE telegram_inbox SET status='unconfirmed' WHERE update_id=?", (update_id,))
                continue
            with self.db:
                phase = 'acknowledging' if status == 'queued' else 'sending'
                self.db.execute("UPDATE telegram_inbox SET status=? WHERE update_id=?", (phase, update_id))
            try:
                result = self.api('sendMessage', {
                    'chat_id': chat_id, 'text': html.escape(response) if buttons else (render_response(response) if response else self._status('Принято', 0)),
                    'parse_mode': 'HTML', 'disable_notification': mode == 0,
                    **({'reply_markup': json.loads(buttons)} if buttons else {'reply_markup': MENU} if text.strip() in ('/start', '/help', '/notifications') else {}),
                })
                status_message = result['message_id']
                if not isinstance(status_message, int):
                    raise ValueError('missing message ID')
            except Exception:
                with self.db:
                    # A lost progress receipt must not suppress the owner's request.
                    outcome = 'unconfirmed' if status == 'queued' else 'unknown'
                    self.db.execute("UPDATE telegram_inbox SET status=? WHERE update_id=?", (outcome, update_id))
                print(f'Telegram delivery {update_id}: outcome unknown', file=sys.stderr)
                continue
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status=?, status_message=? WHERE update_id=?",
                                ('sent' if status == 'fastready' else status, status_message, update_id))

    def drain(self, *, acknowledge=True):
        if acknowledge:
            self.acknowledge()
        rows = self.db.execute("SELECT update_id, chat_id, message_id, text, response, status, status_message, media FROM telegram_inbox "
                               "WHERE status='unconfirmed' OR (status IN ('queued','ready') AND status_message IS NOT NULL) ORDER BY update_id").fetchall()
        for update_id, chat_id, message_id, text, response, status, status_message, media in rows:
            started = time.monotonic()
            if status in ('queued', 'unconfirmed'):
                stop = threading.Event()
                changed = threading.Event()
                mode = self.mode()
                stage = ['Обработка']
                def progress(label):
                    stage[0] = str(label)
                    changed.set()
                def refresh():
                    if status_message is None:
                        return
                    while not stop.wait(1):
                        if (mode == 2 and changed.is_set()) or int(time.monotonic() - started) % (4 if mode == 2 else 15) == 0:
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
                    response = None
                    if media:
                        if getattr(getattr(self.engine, 'model', None), 'personal', False):
                            try:
                                text = attachment_text(self, json.loads(media))
                            except MediaError as exc:
                                response = str(exc)
                            else:
                                with self.db:
                                    self.db.execute("UPDATE telegram_inbox SET text=?, media=NULL WHERE update_id=?", (text, update_id))
                        else:
                            response = 'Вложения доступны в личном режиме.'
                    if response is None:
                        response = self.controls.run('telegram', self.conversation, str(message_id),
                                                     text, f'telegram:{chat_id}:{message_id}', dispatch)
                except (sqlite3.Error, OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError):
                    response = 'Обработка прервана. Сверьте /activity и результат поручения перед повтором.'
                finally:
                    stop.set()
                    thread.join()
                    if had_progress:
                        self.engine.progress = previous
                    else:
                        del self.engine.progress
                with self.db:
                    # Without a progress ID the final reply needs one fresh send.
                    self.db.execute("UPDATE telegram_inbox SET response=?, status=? WHERE update_id=?",
                                    (response, 'fastready' if status_message is None else 'ready', update_id))
                if status_message is None:
                    continue
            unknown = self.db.execute("SELECT count(*) FROM telegram_inbox WHERE status='unknown'").fetchone()[0]
            if unknown:
                response = f'Неизвестен исход доставки ответов: {unknown}. Проверьте status в терминале.\n\n' + response
            with self.db:
                self.db.execute("UPDATE telegram_inbox SET status='sending' WHERE update_id=?", (update_id,))
            try:
                self.api('editMessageText', {'chat_id': chat_id, 'message_id': status_message,
                         'text': render_response(response), 'parse_mode': 'HTML'})
            except Exception as exc:
                permanent = isinstance(exc, urllib.error.HTTPError) and exc.code in (400, 403, 404)
                with self.db:
                    self.db.execute("UPDATE telegram_inbox SET status=? WHERE update_id=?",
                                    ('unknown' if permanent else 'ready', update_id))
                print(f'Telegram delivery {update_id}: edit failed ({type(exc).__name__})', file=sys.stderr)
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
            self.db.execute("UPDATE telegram_inbox SET status='fastready',response=? WHERE status='handling'",
                            ('Обработка команды прервалась. Проверьте /activity перед повтором.',))
            self.db.execute("UPDATE telegram_inbox SET status='unconfirmed' WHERE status='acknowledging'")
            # Initial sends have no ID; final edits can safely be repeated.
            self.db.execute("UPDATE telegram_inbox SET status='ready' WHERE status='sending' AND status_message IS NOT NULL AND response IS NOT NULL")
            self.db.execute("UPDATE telegram_inbox SET status='unknown' WHERE status='sending'")

        self.register_commands()

    def register_commands(self):
        try:
            self.api('setMyCommands', {
                'scope': {'type': 'chat', 'chat_id': self.owner},
                'commands': [{'command': key, 'description': description} for key, description in {**commands(self.engine), 'notifications': 'Настроить уведомления'}.items()],
            })
        except (OSError, RuntimeError) as exc:
            # A freshly created bot may not know the private chat until its first message.
            self.menu_pending = True
            print(f'Telegram menu registration deferred ({type(exc).__name__})', file=sys.stderr)
        else:
            self.menu_pending = False

    def poll(self):
        with open(self.db_path + '.telegram.lock', 'a') as lock:
            try:
                lock_exclusive(lock, blocking=False)
            except BlockingIOError:
                raise RuntimeError('Telegram adapter already running') from None
            self.health('starting')
            try:
                self._poll()
            except (Exception, SystemExit):
                self.health('error')
                raise

    def _poll(self):
        delay = 2
        bound = False
        with ThreadPoolExecutor(max_workers=1) as pool:
            work = None
            while True:
                if work is not None and work.done():
                    work.result()
                    work = None
                try:
                    if not bound:
                        self.bind()
                        bound = True
                    self.acknowledge()
                    if work is None and self.db.execute(
                            "SELECT 1 FROM telegram_inbox WHERE status='unconfirmed' OR "
                            "(status IN ('queued','ready') AND status_message IS NOT NULL) LIMIT 1").fetchone():
                        work = pool.submit(self._drain_pending)
                    row = self.db.execute("SELECT value FROM telegram_meta WHERE key='offset'").fetchone()
                    updates = self.api('getUpdates', {'offset': row[0] if row else 0, 'timeout': 2 if work is not None else 30,
                                                      'allowed_updates': ['message', 'callback_query']})
                except (OSError, json.JSONDecodeError) as exc:
                    if isinstance(exc, urllib.error.HTTPError) and exc.code in (401, 403, 404):
                        print('Telegram authorization failed. Check bot credentials.', file=sys.stderr)
                        raise SystemExit(78)
                    self.health('retrying')
                    print(f'Telegram {type(exc).__name__}, retry in {delay}s', file=sys.stderr)
                    time.sleep(delay)
                    delay = min(delay * 2, 60)
                    continue
                self.ingest(updates)
                self.health('online')
                delay = 2

    def _drain_pending(self):
        worker = Telegram(self.token, self.owner, self.db_path, self.engine, self.project, self.conversation)
        try:
            worker.drain(acknowledge=False)
        finally:
            worker.db.close()



def run(engine, conversation):
    token = os.environ.pop('TELEGRAM_BOT_TOKEN', None)
    owner = os.environ.pop('TELEGRAM_OWNER_ID', '')
    directory = os.environ.pop('CREDENTIALS_DIRECTORY', None)
    if directory:
        try:
            token = (Path(directory) / 'token').read_text(encoding='utf-8').strip()
            owner = (Path(directory) / 'owner').read_text(encoding='utf-8').strip()
        except OSError:
            token = None
    if not token or not re.fullmatch(r'[0-9]+:[a-zA-Z0-9_-]+', token) or not re.fullmatch(r'[1-9][0-9]{0,18}', owner):
        print('Telegram requires a bot token and a positive owner ID.', file=sys.stderr)
        raise SystemExit(78)
    Telegram(token, int(owner), engine.db, engine, engine.project, conversation).poll()
