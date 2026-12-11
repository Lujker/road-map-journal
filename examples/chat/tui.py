"""Line-oriented terminal interface for the shared owner conversation."""
import itertools
import sqlite3
import subprocess
import sys
import threading
import time
import uuid

from channels import dispatch


def run(engine, conversation):
    while True:
        try:
            text = input('> ')
        except (EOFError, KeyboardInterrupt):
            break
        if not text.strip():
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
