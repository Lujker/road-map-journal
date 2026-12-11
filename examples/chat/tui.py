"""Line-oriented terminal interface for the shared owner conversation."""
from concurrent.futures import ThreadPoolExecutor
import itertools
import sqlite3
import subprocess
import sys
import threading
import time
import uuid

from channels import dispatch, queue_message
from chat_commands import quick_reply
from controls import controls


def prepare(engine, conversation, text):
    if not hasattr(engine, 'db'):
        return text
    with sqlite3.connect(engine.db, timeout=30) as db:
        queued_text, acknowledgement = queue_message(db, 'tui', conversation, text)
    if acknowledgement:
        print(acknowledgement, flush=True)
    return queued_text


def run(engine, conversation):
    if sys.stdin.isatty() and sys.stdout.isatty():
        print('Чат с агентом · Telegram и терминал используют один разговор.\n'
              'Введите вопрос после > и нажмите Enter. Например: /status akv-vpn\n'
              '/start — как работать, /activity — ход задачи, Ctrl+D в пустой строке — выход.', flush=True)
    if getattr(getattr(engine, 'model', None), 'personal', False):
        return run_personal(engine, conversation)
    while True:
        try:
            text = input('> ')
        except (EOFError, KeyboardInterrupt):
            break
        if not text.strip():
            continue
        text = prepare(engine, conversation, text)
        if text is None:
            continue
        message_id = str(uuid.uuid4())
        stop = threading.Event()
        spinner = None
        previous_progress = getattr(engine, 'progress', None)
        stage = '✉ Запрос получен'
        started = time.monotonic()

        def progress(label):
            nonlocal stage
            stage = label

        if sys.stdout.isatty():
            if previous_progress is not None:
                engine.progress = progress
            def animate():
                for frame in itertools.cycle('⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'):
                    print(f'\r\033[K{frame} {stage}  ·  {int(time.monotonic() - started)} с', end='', flush=True)
                    if stop.wait(0.1):
                        break
            spinner = threading.Thread(target=animate, daemon=True)
            spinner.start()
        try:
            response = dispatch(engine, 'tui', conversation, message_id, text, f'tui:{message_id}')
        except (OSError, sqlite3.Error, ValueError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError):
            response = 'Обработка прервана. Сверьте состояние поручения перед повтором.'
        finally:
            if spinner:
                stop.set()
                spinner.join()
                if previous_progress is not None:
                    engine.progress = previous_progress
                print('\r\033[K', end='', flush=True)
        print(response)


def run_personal(engine, conversation):
    manager = controls(engine)
    if sys.stdout.isatty():
        engine.progress = lambda stage: print(f'\n{stage}', flush=True)
    def execute(text):
        message_id = str(uuid.uuid4())
        try:
            response = manager.run('tui', conversation, message_id, text, f'tui:{message_id}', dispatch)
        except (OSError, sqlite3.Error, ValueError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError):
            response = 'Обработка прервана. Сверьте состояние перед повтором.'
        print(response, flush=True)
    with ThreadPoolExecutor(max_workers=1) as pool:
        while True:
            try:
                text = input('> ')
            except (EOFError, KeyboardInterrupt):
                break
            if not text.strip():
                continue
            text = prepare(engine, conversation, text)
            if text is None:
                continue
            response = manager.command(conversation, text)
            if response is None:
                response = quick_reply(engine, conversation, text)
            if response is None:
                pool.submit(execute, text)
            else:
                print(response, flush=True)
