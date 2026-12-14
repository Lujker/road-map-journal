"""Durable controls for a running personal conversation turn."""
import hashlib
import sqlite3
from contextlib import closing
import threading
import time
import uuid

from file_lock import lock_exclusive
from codex_model import CodexCancelled


class Controls:
    def __init__(self, engine):
        self.engine = engine
        with closing(sqlite3.connect(engine.db)) as db, db:
            db.execute('''CREATE TABLE IF NOT EXISTS chat_activity (
                conversation TEXT PRIMARY KEY, state TEXT, request TEXT, progress TEXT,
                started REAL, steer TEXT)''')
            db.execute('''CREATE TABLE IF NOT EXISTS chat_interrupted (
                conversation TEXT PRIMARY KEY, request TEXT, progress TEXT, steer TEXT)''')

    def _lock_path(self, conversation):
        key = hashlib.sha256(conversation.encode()).hexdigest()
        return f'{self.engine.db}.{key}.activity.lock'

    def _running(self, conversation):
        with open(self._lock_path(conversation), 'a') as lock:
            try:
                lock_exclusive(lock, blocking=False)
                return False
            except BlockingIOError:
                return True

    def command(self, conversation, text):
        command, _, argument = text.strip().partition(' ')
        if text.strip().lower() in ('остановись', 'что уже нашёл?', 'что уже нашел?') and self._running(conversation):
            command = '/stop' if text.strip().lower() == 'остановись' else '/activity'
        if command not in ('/activity', '/stop', '/steer'):
            return None
        with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT state,progress,started,steer FROM chat_activity WHERE conversation=?', (conversation,)).fetchone()
            if row and row[0] in ('running', 'continuing', 'stopping', 'steering') and not self._running(conversation):
                db.execute("UPDATE chat_activity SET state='interrupted' WHERE conversation=?", (conversation,))
                row = ('interrupted', *row[1:])
            if not row or row[0] not in ('running', 'continuing', 'stopping', 'steering'):
                if command == '/activity' and row and row[0] == 'finished' and row[3]:
                    return f'Последнее уточнение не доставлено: {row[3]}. Отправьте его ещё раз.'
                if command == '/activity' and row and row[0] == 'interrupted':
                    pending = f' Недоставленное уточнение: {row[3]}' if row[3] else ''
                    return f'Предыдущая обработка прервана при перезапуске. Последняя активность: {row[1]}. Проверьте результат перед продолжением.{pending}'
                if command == '/activity':
                    archived = db.execute('SELECT request,progress,steer FROM chat_interrupted WHERE conversation=?', (conversation,)).fetchone()
                    if archived:
                        note = f' Уточнение: {archived[2][:250]}' if archived[2] else ''
                        return f'Сейчас нет активной задачи. Последняя прерванная задача: {archived[0][:250]}. Последний этап: {archived[1]}.{note}'
                return 'Сейчас нет активной задачи.'
            if command == '/activity':
                phase = {'running': 'в работе', 'continuing': 'с учётом уточнения',
                         'stopping': 'останавливается', 'steering': 'передаю уточнение'}[row[0]]
                return f'Агент {phase}. Последний этап: {row[1]} · {int(time.time() - row[2])} с.'
            if command == '/steer' and not argument.strip():
                return 'Укажите уточнение: /steer текст.'
            if row[0] not in ('running', 'continuing'):
                return 'Остановка уже запрошена; дождитесь результата.'
            db.execute('UPDATE chat_activity SET state=?,steer=? WHERE conversation=?',
                       ('steering' if command == '/steer' else 'stopping', argument.strip() if command == '/steer' else None, conversation))
            return ('Уточнение сохранено: прерываю текущий вызов и затем передам его при продолжении.' if command == '/steer'
                    else 'Остановка запрошена; сообщу, когда вызов завершится.')

    def run(self, channel, conversation, message_id, text, source, dispatch):
        with open(self._lock_path(conversation), 'a') as lock:
            lock_exclusive(lock)
            return self._run(channel, conversation, message_id, text, source, dispatch)

    def _run(self, channel, conversation, message_id, text, source, dispatch):
        model = getattr(self.engine, 'model', None)
        if not getattr(model, 'personal', False) or text.strip().startswith('/'):
            return dispatch(self.engine, channel, conversation, message_id, text, source)
        with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
            existing = db.execute('SELECT 1 FROM turns WHERE conversation=? AND channel=? AND message=?', (conversation, channel, message_id)).fetchone()
        if existing:
            return dispatch(self.engine, channel, conversation, message_id, text, source)
        cancel = threading.Event()
        done = threading.Event()
        with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
            db.execute('''INSERT OR REPLACE INTO chat_interrupted
                          SELECT conversation,request,progress,steer FROM chat_activity
                          WHERE conversation=? AND (state!='finished' OR steer IS NOT NULL)''', (conversation,))
            db.execute('INSERT OR REPLACE INTO chat_activity VALUES (?,?,?,?,?,NULL)',
                       (conversation, 'running', text, 'Запрос получен', time.time()))
        previous = getattr(self.engine, 'progress', None)
        def progress(label):
            with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
                db.execute('UPDATE chat_activity SET progress=? WHERE conversation=?', (str(label), conversation))
            if previous:
                previous(label)
        def watch():
            while not done.wait(.2):
                with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
                    row = db.execute('SELECT state FROM chat_activity WHERE conversation=?', (conversation,)).fetchone()
                if row and row[0] in ('stopping', 'steering'):
                    cancel.set()
        watcher = threading.Thread(target=watch, daemon=True)
        watcher.start()
        self.engine.progress = progress
        old_model_progress = getattr(model, 'progress', None)
        model.progress = progress
        model.cancel_event = cancel
        first_message = message_id
        continued = False
        finished = False
        try:
            while True:
                try:
                    response = dispatch(self.engine, channel, conversation, message_id, text, source)
                    with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
                        db.execute('BEGIN IMMEDIATE')
                        state, note = db.execute('SELECT state,steer FROM chat_activity WHERE conversation=?', (conversation,)).fetchone()
                        if state == 'steering':
                            response += '\nУточнение не доставлено: вызов завершился до прерывания. Отправьте его ещё раз.'
                        elif state == 'stopping':
                            response += '\nАгент успел завершить работу до остановки.'
                        if continued:
                            db.execute('UPDATE turns SET response=? WHERE conversation=? AND channel=? AND message=?',
                                       (response, conversation, channel, first_message))
                        db.execute("UPDATE chat_activity SET state='finished',steer=? WHERE conversation=?",
                                   (note if state == 'steering' else None, conversation))
                    finished = True
                    return response
                except CodexCancelled:
                    with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
                        db.execute("UPDATE turns SET response=? WHERE conversation=? AND channel=? AND message=? AND response IS NULL",
                                   ('Вызов прерван по запросу владельца; результат и побочные действия требуют проверки.', conversation, channel, message_id))
                        row = db.execute('SELECT request,progress,steer FROM chat_activity WHERE conversation=?', (conversation,)).fetchone()
                        if row[2]:
                            db.execute("UPDATE chat_activity SET state='continuing' WHERE conversation=?", (conversation,))
                    if not row[2]:
                        finished = True
                        return 'Вызов остановлен. Уже выполненные действия и результат проверьте перед повтором.'
                    cancel.clear()
                    text = f'Продолжите задачу после прерывания. Исходная задача: {row[0]}\nПоследняя активность: {row[1]}\nУточнение владельца: {row[2]}\nПроверьте уже выполненные действия перед продолжением.'
                    message_id = str(uuid.uuid4())
                    source = f'{channel}:continuation:{message_id}'
                    continued = True
        finally:
            done.set()
            watcher.join()
            model.cancel_event = None
            model.progress = old_model_progress
            self.engine.progress = previous
            with closing(sqlite3.connect(self.engine.db, timeout=30)) as db, db:
                db.execute("UPDATE chat_activity SET state=? WHERE conversation=?", ('finished' if finished else 'interrupted', conversation))


def controls(engine):
    if not hasattr(engine, '_controls'):
        engine._controls = Controls(engine)
    return engine._controls
