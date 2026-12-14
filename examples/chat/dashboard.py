"""Interactive terminal view of the shared conversation."""
import json
import sqlite3
from contextlib import closing
import threading
import time
import uuid
import unicodedata
from pathlib import Path

from channels import dispatch
from chat_commands import quick_reply
from controls import controls


def cells(text):
    return sum(0 if unicodedata.combining(ch) else 2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1 for ch in text)


def wrap(text, width):
    result, current, used = [], '', 0
    for char in text:
        size = cells(char)
        if current and used + size > width:
            result.append(current)
            current, used = '', 0
        current += char
        used += size
    result.append(current)
    return result


def snapshot(engine, conversation, now=None):
    now = time.time() if now is None else now
    health = 'неизвестно'
    try:
        data = json.loads(Path(str(engine.db) + '.telegram-health.json').read_text(encoding='utf-8'))
        poll = data.get('last_poll')
        if data.get('state') == 'online' and type(poll) in (int, float) and 0 <= now - poll <= 150:
            health = f"в сети · неизвестных {data.get('unknown', 0)} · ожидают {data.get('pending', 0)}"
        else:
            health = 'нет свежего опроса'
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    turns, activity, project = [], 'свободен', Path(engine.project).name
    try:
        with closing(sqlite3.connect(engine.db, timeout=.1)) as db, db:
            turns = db.execute('SELECT channel,input,response FROM turns WHERE conversation=? ORDER BY rowid DESC LIMIT 100', (conversation,)).fetchall()[::-1]
            row = db.execute('SELECT state,progress,started FROM chat_activity WHERE conversation=?', (conversation,)).fetchone()
            if row and row[0] in ('running', 'continuing', 'stopping', 'steering'):
                activity = f'{row[0]} · {row[1]} · {max(0, int(now - row[2]))} с'
            row = db.execute('SELECT project FROM chat_context WHERE conversation=?', (conversation,)).fetchone()
            if row and row[0]:
                project = row[0]
    except (sqlite3.Error, TypeError, ValueError):
        pass
    return turns, activity, project, health


def run(engine, conversation):
    import curses
    manager = controls(engine)
    state = {'working': False, 'notice': '', 'draft': '', 'cursor': 0, 'scroll': 0, 'help': False}

    def send(text):
        message = str(uuid.uuid4())
        try:
            result = manager.run('tui', conversation, message, text, f'tui:{message}', dispatch)
            state['notice'] = result or ''
        except Exception:
            state['notice'] = 'Обработка прервана. Сверьте состояние перед повтором.'
        finally:
            state['working'] = False

    def screen(win):
        curses.raw()
        try:
            curses.curs_set(1)
        except curses.error:
            pass
        win.timeout(250)
        win.keypad(True)
        previous = None
        shortcuts = {curses.KEY_F2: '/who', curses.KEY_F3: '/activity', curses.KEY_F4: '/usage'}
        while True:
            height, width = win.getmaxyx()
            win.erase()
            def line(y, text, style=0):
                if 0 <= y < height and width > 1:
                    try:
                        win.addnstr(y, 0, str(text).replace('\t', ' '), width - 1, style)
                    except curses.error:
                        pass
            turns, activity, project, telegram = snapshot(engine, conversation)
            line(0, f' Личный чат  ·  проект: {project}', curses.A_BOLD)
            line(1, f' Агент: {activity}  |  Telegram: {telegram}')
            if previous != (width, turns):
                previous = (width, turns)
                history = []
                for channel, text, response in turns:
                    for label, content in ((f'Вы · {channel}', text), ('Агент', response)):
                        if content is None:
                            continue
                        history.append(label + ':')
                        for part in str(content).splitlines() or ['']:
                            history.extend('  ' + item for item in wrap(part, max(1, width - 3)))
                        history.append('')
            lines = history.copy()
            if state['notice'] and (not turns or state['notice'] != turns[-1][-1]):
                for part in state['notice'].splitlines():
                    lines.extend(wrap(part, max(1, width - 2)))
            if state['help']:
                lines += ['Помощь:', 'Enter — отправить · Ctrl+C — остановить агента',
                          'PgUp/PgDn — история · F1 — помощь · Ctrl+D — выход',
                          'Стрелки, Home, End, Backspace и Delete редактируют ввод.']
            available = max(0, height - 5)
            end = max(0, len(lines) - state['scroll'])
            for y, text in enumerate(lines[max(0, end - available):end], 2):
                line(y, text)
            line(height - 3, 'F1 помощь · F2 агент · F3 ход · F4 токены · PgUp/PgDn история · Ctrl+C стоп · Ctrl+D выход', curses.A_REVERSE)
            line(height - 2, '─' * max(0, width - 1))
            draft, cursor = state['draft'], state['cursor']
            start = cursor
            while start and cells(draft[start - 1:cursor]) <= max(1, width - 4):
                start -= 1
            line(height - 1, '> ' + draft[start:])
            try:
                win.move(height - 1, min(width - 1, 2 + cells(draft[start:cursor])))
                win.refresh()
                key = win.get_wch()
            except curses.error:
                continue
            if key == curses.KEY_RESIZE:
                continue
            if key == '\x04':
                if state['working']:
                    state['notice'] = 'Агент работает. Сначала остановите его и дождитесь завершения.'
                    continue
                break
            if key == '\x03':
                state['notice'] = manager.command(conversation, '/stop')
            elif key in shortcuts:
                action = shortcuts[key]
                state.update(scroll=0, help=False, notice=manager.command(conversation, action) or quick_reply(engine, conversation, action))
            elif key == curses.KEY_F1:
                state['scroll'] = 0
                state['help'] = not state['help']
            elif key == curses.KEY_PPAGE:
                state['scroll'] = min(len(lines), state['scroll'] + max(1, available - 1))
            elif key == curses.KEY_NPAGE:
                state['scroll'] = max(0, state['scroll'] - max(1, available - 1))
            elif key == curses.KEY_LEFT:
                state['cursor'] = max(0, cursor - 1)
            elif key == curses.KEY_RIGHT:
                state['cursor'] = min(len(draft), cursor + 1)
            elif key == curses.KEY_HOME:
                state['cursor'] = 0
            elif key == curses.KEY_END:
                state['cursor'] = len(draft)
            elif key in ('\x7f', '\b', curses.KEY_BACKSPACE):
                if cursor:
                    state['draft'] = draft[:cursor - 1] + draft[cursor:]
                    state['cursor'] -= 1
            elif key == curses.KEY_DC:
                state['draft'] = draft[:cursor] + draft[cursor + 1:]
            elif key in ('\n', '\r', curses.KEY_ENTER):
                if not draft.strip():
                    continue
                result = manager.command(conversation, draft)
                if result is None:
                    result = quick_reply(engine, conversation, draft)
                if result is None and state['working']:
                    state.update(scroll=0, notice='Агент занят. Текст остался во вводе. Для уточнения — /steer текст.')
                    continue
                state.update(draft='', cursor=0, scroll=0, notice='', help=False)
                if result is not None:
                    state['notice'] = result
                else:
                    state['working'] = True
                    threading.Thread(target=send, args=(draft,), daemon=True).start()
            elif isinstance(key, str) and key.isprintable():
                state['draft'] = draft[:cursor] + key + draft[cursor:]
                state['cursor'] += len(key)
    curses.wrapper(screen)
