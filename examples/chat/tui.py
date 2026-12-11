"""Line-oriented terminal interface for the shared owner conversation."""
import uuid
import sqlite3
import subprocess

from channels import dispatch


def run(engine, conversation):
    def send(text):
        message_id = str(uuid.uuid4())
        try:
            print(dispatch(engine, 'tui', conversation, message_id, text, f'tui:{message_id}'))
        except (OSError, sqlite3.Error, ValueError, RuntimeError, subprocess.SubprocessError, KeyError, TypeError):
            print('Обработка прервана. Сверьте состояние поручения перед повтором.')

    print('Поручения — терминал владельца')
    print('Введите номер поручения, чтобы открыть его, или напишите сообщение.')
    print('с — список   о — открыть по названию   у — уточнить   ? — помощь   0 — выход')
    send('/list')
    while True:
        try:
            text = input('\nДействие или сообщение: ').strip()
            if text == '0':
                break
            if text.isascii() and text.isdecimal():
                text = '/use ' + text
            elif text.casefold() == 'с':
                text = '/list'
            elif text.casefold() == 'о':
                name = input('Название (Enter — открытое поручение): ').strip()
                text = '/use ' + name if name else '/show'
            elif text.casefold() == 'у':
                text = '/clarify ' + input('Уточнение: ').strip()
            elif text == '?':
                text = '/help'
            if text:
                send(text.strip())
        except (EOFError, KeyboardInterrupt):
            print()
            break
