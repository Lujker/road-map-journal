"""Owner routine menu shared by the chat transports. Scheduling stays in roadctl."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import subprocess
import time

BACK = [('К списку', 'list')]
ADD = ('Добавить', 'add')
EXAMPLE = '/routines add 2h Проверить состояние сборки и сообщить об ошибках'


def road(engine, *args):
    result = subprocess.run(['node', str(engine.cli), *args], cwd=engine.project,
                            capture_output=True, encoding='utf-8', timeout=12,
                            env={**os.environ, 'ROADCTL_VIA': 'owner-chat'})
    if result.returncode:
        raise ValueError((result.stderr or result.stdout or 'roadctl отказал в операции')[:350].strip())
    return result.stdout


def overview(engine):
    return json.loads(road(engine, 'autonomy', '--json'))[0]['routines']


def summary(row):
    return f"{row['id']} · {row['title']} · {row.get('every') or row.get('calendar') or 'по событию'}"


def details(info):
    h = info['header']
    row = info['state']
    lines = [summary(row), f"{row['agent']} · {row['model']} · {row['env']}"]
    if h.get('hours'):
        lines.append('Окно: ' + h['hours'])
    steps = info['sections'].get('Steps', '').strip()
    lines.append(steps.removesuffix('\n2. Follow only these instructions; do not take additional initiative.'))
    reasons = {'not approved': 'нет разрешения', 'disabled': 'выключена',
               'board switch off': 'расписание на паузе', 'outside hours': 'вне рабочего окна'}
    state = ', '.join(reasons.get(r, r) for r in row['reasons'])
    lines.append('Статус: ' + (state or ('пора выполнить' if row['due'] else 'ожидает срока')))
    return '\n'.join(lines)


def signature(data):
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def preview(engine, command):
    action, _, rest = command.partition(' ')
    rid, _, value = rest.strip().partition(' ')
    if action in ('add', 'new'):
        if action == 'new':
            parts = value.split(maxsplit=3)
            if len(parts) != 4:
                raise ValueError('/routines new 2h АГЕНТ МОДЕЛЬ СРЕДА Что делать')
            agent, model, env, value = parts
        else:
            profile = os.environ.get('RMJ_ROUTINE_PROFILE', '').split()
            if len(profile) != 3:
                raise ValueError('Укажите исполнителя: /routines new 2h АГЕНТ МОДЕЛЬ СРЕДА Что делать')
            agent, model, env = profile
        if any(not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._:@/-]*', part) for part in (agent, model, env)):
            raise ValueError('Некорректный профиль исполнителя.')
        if not re.fullmatch(r'\d+[mhd]', rid) or not value or value.startswith('--'):
            raise ValueError('Пример: ' + EXAMPLE)
        args = ['routine', 'new', 'r-' + signature(command)[:8], value[:80], '--every', rid,
                '--agent', agent, '--model', model, '--env', env, '--steps', value]
        return args, f'Создать выключенную рутину каждые {rid}?\n{value}\n{agent} · {model} · {env}', None
    if action in ('start', 'pause') and not rest:
        data = overview(engine)
        enabled = [r for r in data['items'] if r['enabled']]
        if action == 'pause':
            return ['autonomy', 'routines', 'off', '--by', 'owner'], f'Приостановить новые запуски на доске {engine.project}?', data['enabled']
        lines = [f'Включить расписание доски {engine.project}?', 'Включённые рутины:']
        lines.extend(f"{summary(r)} · {r['agent']} · {r['model']} · {r['env']}" for r in enabled)
        if any('external' in r['approved'] for r in enabled):
            raise ValueError('Для запуска рутин с внешней записью нужно отдельное согласование прав.')
        if not enabled:
            lines.append('Нет включённых рутин.')
        basis = [data['enabled'], [{k: v for k, v in r.items() if k not in ('due', 'diagnostic', 'run_now', 'reasons')} for r in enabled]]
        return ['autonomy', 'routines', 'on', '--by', 'owner'], '\n'.join(lines), basis
    if not re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9._-]*', rid):
        raise ValueError('Выберите рутину через /routines.')
    info = json.loads(road(engine, 'routine', 'show', rid, '--json'))
    text = details(info)
    basis = [info['header'], info['sections']]
    if action in ('on', 'off', 'resume') and not value:
        args = ['routine', action, rid, '--by', 'owner']
        if action == 'on':
            if 'external' in info['state']['approved']:
                raise ValueError('Рутина с внешней записью требует отдельного согласования прав.')
            sections = info['sections']
            goal = sections.get('Goal', '').strip()
            if goal != 'Goal: ' + info['state']['title']:
                text += '\nЦель · ' + goal
            write = sections.get('May write', '').strip()
            if write == '- Record only the result of this check on the board. No external writes.':
                write = 'Только результат проверки на доске.'
            escalate = sections.get('Escalate', '').strip()
            if escalate == '- If an instruction cannot be completed within this scope, ask the owner; do not improvise.':
                escalate = 'Если прав недостаточно, спросить владельца.'
            text += f'\nЗапись · {write}\n{escalate}\nВнешние изменения запрещены.'
            args += ['--scope', 'read+board', '--source', 'owner-chat']
        label = {'on': 'Включить', 'off': 'Отключить', 'resume': 'Снять блокировку после ошибки'}[action]
        return args, f'{label}?\n{text}', basis
    if action in ('every', 'steps', 'hours') and value and not value.startswith('--'):
        args = ['routine', 'edit', rid, '--' + action, value, '--by', 'owner']
        field = {'every': 'интервал', 'steps': 'действие', 'hours': 'рабочее окно'}[action]
        return args, f'{text}\nИзменить {field} на «{value}»? После изменения нужно включить заново.', basis
    raise ValueError('Доступные команды — /routines.')


def panel(engine, conversation, command=''):
    """Return display text and labelled actions. A confirmed proposal is consumed once."""
    try:
        command = command.strip() or 'list'
        if len(command) > 1200 or any(ord(char) < 32 for char in command):
            raise ValueError('Нужна одна строка до 1200 символов.')
        action, _, rest = command.partition(' ')
        personal = getattr(getattr(engine, 'model', None), 'personal', False)
        if action == 'list':
            data = overview(engine)
            page = int(rest) if rest.isdigit() and len(rest) <= 6 else 1
            start = max(0, page - 1) * 8
            rows = data['items'][start:start + 8]
            lines = ['Расписание · ' + ('включено' if data['enabled'] else 'на паузе'),
                     'Только указанные действия. Поиск новых задач выключен.']
            buttons = []
            for row in rows:
                mark = '○' if not row['enabled'] else '●' if not row['reasons'] else '◐'
                lines.append(mark + ' ' + summary(row))
                buttons.append((mark + ' ' + row['title'][:45], 'show ' + row['id']))
            if not rows:
                lines.append('Список пуст.')
            if start:
                buttons.append(('Назад', f'list {page-1}'))
            if start + 8 < len(data['items']):
                buttons.append(('Дальше', f'list {page+1}'))
            if rows:
                lines.append('/routines show ' + rows[0]['id'] + (' · /routines list 2' if len(data['items']) > 8 else ''))
            if personal:
                switch = ('Приостановить всё', 'pause') if data['enabled'] else ('Включить расписание', 'start')
                buttons.extend([ADD, switch])
                lines.extend([EXAMPLE, f'/routines {switch[1]} — {switch[0].lower()}'])
            return '\n'.join(lines), buttons
        if action in ('show', 'history') and re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9._-]*', rest):
            info = json.loads(road(engine, 'routine', 'show', rest, '--json'))
            if action == 'history':
                log = [f"{e['date']} · {e['text'][:450]}" for e in info['log']]
                return '\n'.join(log) or 'Журнал пуст.', [('К рутине', 'show ' + rest)] + BACK
            lines = [details(info), f'/routines history {rest}']
            buttons = [('История', 'history ' + rest)]
            if personal:
                toggle = ('Отключить', 'off') if info['state']['enabled'] else ('Включить', 'on')
                buttons.append((toggle[0], toggle[1] + ' ' + rest))
                lines += [f'/routines {toggle[1]} {rest}', f'/routines every {rest} 2h',
                          f'/routines hours {rest} mon-fri 09:00-18:00', f'/routines steps {rest} Новый текст']
                buttons.extend([('Каждые ' + span, f'every {rest} {span}') for span in ('30m', '2h', '1d')])
                if info['header'].get('hold'):
                    buttons.append(('Снять блокировку', 'resume ' + rest))
                    lines.append('/routines resume ' + rest)
            return '\n'.join(lines)[:3200], buttons + BACK
        if not personal:
            raise ValueError('Изменения доступны только в личном чате.')
        if command in ('add', 'new'):
            return ('Напишите одной строкой. Например:\n' + EXAMPLE +
                    '\nИнтервал от 5m до 30d. Свой профиль:\n/routines new 2h АГЕНТ МОДЕЛЬ СРЕДА Что делать'), BACK
        with closing(sqlite3.connect(engine.db)) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS routine_preview (conversation TEXT PRIMARY KEY, code TEXT, command TEXT, digest TEXT, expires INTEGER)')
            if action == 'confirm':
                db.execute('BEGIN IMMEDIATE')
                row = db.execute('SELECT command,digest FROM routine_preview WHERE conversation=? AND code=? AND expires>?',
                                 (conversation, rest, time.time())).fetchone()
                if not row:
                    raise ValueError('Подтверждение устарело. Откройте /routines заново.')
                db.execute('DELETE FROM routine_preview WHERE conversation=?', (conversation,))
                db.commit()
                args, _, basis = preview(engine, row[0])
                if signature([args, basis]) != row[1]:
                    raise ValueError('Данные изменились. Проверьте /routines заново.')
                board = Path(road(engine, 'where').strip())
                sync = json.loads((board / 'config.json').read_text(encoding='utf-8')).get('autosync') is True
                road(engine, *args)
                message = 'Сохранено на локальной доске.'
                if sync:
                    try:
                        result = json.loads(road(engine, 'save', 'Owner chat routines', '--json'))
                        if result['status'] in ('pushed', 'nothing-to-save'):
                            message = 'Сохранено и синхронизировано.'
                    except (ValueError, OSError, subprocess.TimeoutExpired):
                        message += ' Синхронизация не подтверждена. Проверьте состояние доски перед запуском.'
                status, buttons = panel(engine, conversation)
                return message + '\n' + status, buttons
            args, text, basis = preview(engine, command)
            if len(text) > 3000:
                raise ValueError('Слишком много данных для подтверждения в чате. Проверьте рутину целиком.')
            code = secrets.token_hex(4)
            db.execute('INSERT OR REPLACE INTO routine_preview VALUES (?,?,?,?,?)',
                       (conversation, code, command, signature([args, basis]), int(time.time()) + 300))
            return text + '\n/routines confirm ' + code, [('Подтвердить', 'confirm ' + code)] + BACK
    except (OSError, sqlite3.Error, subprocess.TimeoutExpired, KeyError, TypeError, IndexError, json.JSONDecodeError):
        return 'Не удалось проверить результат. Сверьте /routines перед повтором.', BACK
    except ValueError as exc:
        return str(exc), BACK
