"""Shared command handling for chat transports."""
import re
import json
import sqlite3


def dispatch(engine, channel, conversation, message_id, text, source):
    command, _, argument = text.strip().partition(' ')
    argument = argument.strip()
    if command == '/new':
        return 'Опишите задачу: что сделать, какой результат нужен и кому поручить. Перед сохранением вы увидите предложение и сможете его подтвердить.'
    if command in ('/start', '/help'):
        return ('Опишите работу обычными словами. Команды: /status ИМЯ — сводка проекта, /list — поручения, '
                '/show [номер или название] — состояние, /use [номер или название] — выбрать, '
                '/clarify текст — уточнить выбранное поручение. Изменения требуют подтверждения.')
    if command not in ('/list', '/show', '/use', '/clarify'):
        if re.fullmatch(r'(?:confirm|подтверждаю) [0-9a-f]{8}', text.strip().lower()):
            return engine.handle(channel, conversation, message_id, text, source, commands=True)
        return engine.handle(channel, conversation, message_id, text, source)
    with sqlite3.connect(engine.db) as db:
        db.execute('CREATE TABLE IF NOT EXISTS chat_selection (project TEXT, conversation TEXT, assignment TEXT, PRIMARY KEY(project, conversation))')
        db.execute('CREATE TABLE IF NOT EXISTS chat_lists (project TEXT, conversation TEXT, channel TEXT, ids TEXT, PRIMARY KEY(project, conversation, channel))')
        selected = db.execute('SELECT assignment FROM chat_selection WHERE project=? AND conversation=?',
                              (engine.project, conversation)).fetchone()
        if command == '/clarify':
            if not argument:
                return 'Укажите текст: /clarify текст. Сначала выберите поручение через /use.'
            return engine.handle(channel, conversation, message_id, text, source, commands=True)
        items = engine._road('list')
        if command == '/list':
            page = int(argument) if argument.isdecimal() and int(argument) > 0 else 1
            page_items = items[(page - 1) * 10:page * 10]
            db.execute('INSERT INTO chat_lists VALUES (?,?,?,?) ON CONFLICT(project,conversation,channel) DO UPDATE SET ids=excluded.ids',
                       (engine.project, conversation, channel, json.dumps([item['id'] for item in page_items])))
            states = {'open': 'открыто', 'saved': 'сохранено', 'accepted': 'принято', 'started': 'запущено', 'done': 'завершено'}
            lines = [f"{i}. {item['outcome'][:160]} — {states.get(item.get('state'), item.get('state', 'неизвестно'))}"
                     for i, item in enumerate(page_items, 1)]
            if len(items) > page * 10:
                lines.append(f'Следующая страница: /list {page + 1}')
            if lines and channel == 'telegram':
                lines.append('Чтобы открыть поручение, отправьте его номер.')
            return '\n'.join(lines) or 'На этой странице поручений нет.'
        if argument:
            if argument.isdecimal():
                index = int(argument) - 1
                snapshot = db.execute('SELECT ids FROM chat_lists WHERE project=? AND conversation=? AND channel=?', (engine.project, conversation, channel)).fetchone()
                ids = json.loads(snapshot[0]) if snapshot else []
                matches = [item for item in items if 0 <= index < len(ids) and item['id'] == ids[index]]
            else:
                matches = [item for item in items if item['id'] == argument or argument.casefold() in item['outcome'].casefold()]
        else:
            matches = [item for item in items if selected and item['id'] == selected[0]]
        if len(matches) != 1:
            return 'Поручение не найдено или название неоднозначно. Укажите номер или полное название из /list.'
        item = matches[0]
        if command == '/use':
            db.execute('INSERT INTO chat_selection VALUES (?,?,?) ON CONFLICT(project,conversation) DO UPDATE SET assignment=excluded.assignment',
                       (engine.project, conversation, item['id']))
            db.commit()
        return engine._describe(engine._road('show', item['id']))
