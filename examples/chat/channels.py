"""Shared command handling for chat transports."""
import re
import json
import sqlite3

from chat_commands import quick_reply


def queue_message(db, channel, conversation, text):
    """Return (text to execute, acknowledgement); caller commits with its inbox."""
    db.execute('CREATE TABLE IF NOT EXISTS chat_queue_arm (channel TEXT, conversation TEXT, PRIMARY KEY(channel, conversation))')
    parts = text.strip().split(maxsplit=1)
    explicit = bool(parts and parts[0] == '/queue')
    if explicit and len(parts) == 1:
        db.execute('INSERT OR IGNORE INTO chat_queue_arm VALUES (?,?)', (channel, conversation))
        return None, 'Следующее обычное сообщение поставлю в очередь.'
    request = parts[1] if explicit else text
    normalized = request.strip().lower()
    control = normalized in ('остановись', 'что уже нашёл?', 'что уже нашел?')
    confirmation = re.fullmatch(r'(?:confirm|подтверждаю) [0-9a-f]{8}', normalized)
    if explicit and (control or confirmation or normalized.startswith('/')):
        return None, 'Для очереди напишите задачу своими словами. Служебную команду отправьте отдельно.'
    if normalized and not normalized.startswith('/') and not control and not confirmation:
        consumed = db.execute('DELETE FROM chat_queue_arm WHERE channel=? AND conversation=?', (channel, conversation)).rowcount
        if explicit or consumed:
            return request, 'Поставлено в очередь; выполню после текущей работы.'
    return text, None


def dispatch(engine, channel, conversation, message_id, text, source):
    reply = quick_reply(engine, conversation, text)
    if reply is not None:
        return reply
    command, _, argument = text.strip().partition(' ')
    argument = argument.strip()
    if command == '/new':
        return 'Опишите задачу: что сделать, какой результат нужен и кому поручить. Перед сохранением вы увидите предложение и сможете его подтвердить.'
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
