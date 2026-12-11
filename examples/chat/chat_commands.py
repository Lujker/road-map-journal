"""Owner command menu and local replies shared by Telegram and the terminal."""
import json
import re
import sqlite3

from codex_model import MODEL_LABEL


COMMANDS = {
    'start': 'Как пользоваться личным чатом',
    'help': 'Команды и примеры',
    'queue': 'Следующий запрос в очередь: /queue или /queue текст',
    'activity': 'Что сейчас делает агент',
    'stop': 'Остановить активную задачу',
    'steer': 'Уточнить активную задачу: /steer текст',
    'who': 'Агент, модель и рабочая доска',
    'usage': 'Расход последнего обращения к модели',
    'status': 'Состояние доски: /status проект',
    'card': 'Открыть карточку: /card ID',
    'list': 'Список поручений',
    'show': 'Открыть поручение: /show номер',
    'use': 'Выбрать поручение: /use номер',
    'clarify': 'Уточнить выбранное поручение: /clarify текст',
    'source': 'Найти исходную реплику: /source ссылка',
    'new': 'Как создать поручение',
}


def quick_reply(engine, conversation, text):
    parts = text.strip().split(maxsplit=1)
    if not parts or not re.fullmatch(r'/[a-zA-Z][a-zA-Z0-9_]*', parts[0]):
        return None
    name = parts[0][1:]
    if name not in COMMANDS:
        return 'Неизвестная команда. Список доступных команд — /help.'
    if name == 'start':
        return ('Напишите вопрос или задачу своими словами. Например: «Что сейчас происходит с akv-vpn?»\n\n'
                'Пока агент работает, /activity покажет текущий этап. Чтобы изменить эту задачу, '
                'напишите /steer и уточнение. Для отдельной задачи на потом отправьте /queue и следующим сообщением сам запрос.\n\n'
                'Поручение — сохранённая на доске задача: кому передана работа и какой результат нужен. '
                'Поручения можно посмотреть через /list. Для обычного вопроса достаточно написать в чат.\n\n'
                'В терминале Home WSL этот же разговор открывается командой rmj-tui. Все команды — /help.')
    if name == 'help':
        return '\n'.join(f'/{key} — {description}' for key, description in COMMANDS.items())
    if name == 'who':
        personal = getattr(getattr(engine, 'model', None), 'personal', False)
        return f'{MODEL_LABEL}\nРежим: {"личный агент" if personal else "проектный помощник"}\nДоска: {engine.project}'
    if name == 'usage':
        with sqlite3.connect(engine.db) as db:
            row = db.execute('SELECT basis FROM session_transitions WHERE conversation=? ORDER BY rowid DESC LIMIT 1',
                             (conversation,)).fetchone()
        if not row:
            return 'В этом разговоре пока нет завершённого обращения к модели.'
        usage = json.loads(row[0]).get('usage') or {}
        lines = ['Последнее обращение к основному агенту, токены:']
        for field, label in [('input_tokens', 'Вход'), ('cached_input_tokens', 'Из них в кеше'), ('output_tokens', 'Выход')]:
            value = usage.get(field)
            lines.append(f'{label}: {value if value is not None else "нет данных"}')
        return '\n'.join(lines)
    if name in ('card', 'source') and len(parts) == 1:
        return COMMANDS[name]
    return None
