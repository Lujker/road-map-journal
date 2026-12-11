"""Durable conversation turns shared by local chat adapters."""
import fcntl
import hashlib
import platform
import os
import json
import re
import sqlite3
import subprocess
import tempfile

from codex_model import AGENT, EFFORT, MODEL, MODEL_LABEL, CodexModel
from continuity import prepare
from host_capabilities import host_capabilities
from workspace_records import lookup, workspace_root
from worker import bind_project, status as worker_receipts
from pathlib import Path


class Engine:
    def __init__(self, db, project, model):
        self.db, self.project, self.model = str(Path(db).resolve()), str(Path(project).resolve()), model
        bind_project(self.db, self.project)
        self.progress = lambda stage: None
        self.cli = Path(__file__).resolve().parents[2] / 'scripts' / 'roadctl.mjs'
        with sqlite3.connect(self.db) as c:
            c.executescript('''CREATE TABLE IF NOT EXISTS turns (conversation TEXT, channel TEXT, message TEXT, input TEXT, source TEXT, response TEXT, PRIMARY KEY(conversation,channel,message));
            CREATE TABLE IF NOT EXISTS sessions (conversation TEXT PRIMARY KEY, native TEXT, pending TEXT);
            CREATE TABLE IF NOT EXISTS decisions (conversation TEXT, proposal TEXT, assignment TEXT, source TEXT, PRIMARY KEY(conversation, proposal));
            CREATE TABLE IF NOT EXISTS chat_context (conversation TEXT PRIMARY KEY, project TEXT, card TEXT);
            CREATE TABLE IF NOT EXISTS chat_continuity (conversation TEXT PRIMARY KEY, boundary INTEGER, handoff TEXT);
            CREATE TABLE IF NOT EXISTS session_transitions (conversation TEXT, channel TEXT, message TEXT, previous_native TEXT,
                native TEXT, mode TEXT, basis TEXT, PRIMARY KEY(conversation,channel,message));''')

    def _road(self, *args):
        self.progress('📋 roadctl · ' + {'save': 'сохраняю поручение', 'instruct': 'сохраняю уточнение'}.get(args[0], 'читаю поручения'))
        result = subprocess.run(['node', str(self.cli), 'assignment', *args], cwd=self.project, text=True, capture_output=True, check=True)
        return json.loads(result.stdout)

    def _portfolio_status(self):
        self.progress('📊 roadctl · сверяю доски проектов')
        # The full set of snapshots can exceed the CLI pipe buffer on exit.
        with tempfile.TemporaryFile() as output:
            subprocess.run(['node', str(self.cli), 'project', 'snapshot', '--all',
                            '--consumer', 'owner-chat', '--json'], cwd=self.project,
                           stdout=output, stderr=subprocess.PIPE, check=True)
            output.seek(0)
            boards = json.load(output)
        rows = []
        for board in boards:
            active = board['active']
            rows.append({'project': board['project'],
                         'doing': [c['title'] for c in active if c['status'] == 'doing'],
                         'review': sum(c['status'] == 'review' for c in active),
                         'blocked': sum(c['status'] == 'blocked' for c in active),
                         'next': [c['title'] for c in board['next'][:2]]})
        return rows

    def _project_status(self, name):
        self.progress('📊 roadctl · читаю статус проекта')
        if name is not None and (not isinstance(name, str) or not re.fullmatch(r'[\w][\w. -]{0,127}', name)):
            return 'Укажите имя проекта, например /status akv-vpn.'
        result = subprocess.run(
            ['node', str(self.cli), *(['--project', name] if name else []), 'project', 'snapshot',
             '--consumer', 'owner-chat', '--view', 'skill', '--json'],
            cwd=self.project, text=True, capture_output=True)
        if result.returncode:
            if 'unknown project ' in result.stderr:
                return f'Доска проекта «{name}» не найдена.'
            return f'Не удалось прочитать доску проекта «{name}».'
        board = json.loads(result.stdout)
        active = board['active']
        lines = [f"По локальной доске {board['project']}:"]
        for state, label in [('doing', 'В работе'), ('review', 'На проверке'), ('blocked', 'Заблокировано')]:
            cards = [card for card in active if card['status'] == state]
            lines.append(f'{label}: {len(cards)}.')
            for card in cards[:2]:
                lines.append(f"• {card['id']} — {card['title'][:180]}")
        lines.append('Ближайшие готовые задачи:')
        lines.extend(f"• {card['id']} — {card['title'][:180]}" for card in board['next'][:3])
        if not board['next']:
            lines.append('Нет в текущей выборке.')
        return '\n'.join(lines)

    def _card_details(self, project, card):
        self.progress(f'📄 roadctl · открываю карточку {card}')
        args = ['node', str(self.cli)]
        if project:
            args.extend(['--project', project])
        result = subprocess.run([*args, 'show', card, '--json'], cwd=self.project, text=True, capture_output=True)
        if result.returncode:
            return f'Не удалось открыть карточку {card} на доске {project or "текущего проекта"}.'
        data = json.loads(result.stdout)
        header = data['header']
        lines = [f"{header['id']} — {header['title']} ({project or 'текущий проект'})"]
        paragraphs = [part.strip() for part in data['sections'].get('Goal', '').split('\n\n')
                      if part.strip() and not part.strip().startswith('Пункт ')]
        if paragraphs:
            lines.extend(part[:500] for part in paragraphs[:3])
        criteria = data['criteria']
        lines.append(f"Отмечено выполненными: {sum(item['mark'] == 'x' for item in criteria)} из {len(criteria)}.")
        notes = [part.strip('- ') for part in data['sections'].get('Evidence', '').splitlines() if part.strip()]
        handoff = data['sections'].get('Handoff', '').strip()
        if handoff or notes:
            lines.append('По карточке: ' + (handoff or notes[-1])[:650])
        elif data['log']:
            last = data['log'][-1]
            lines.append(f"Последняя запись ({last['date']}): {last['text'][:600]}")
        lines.extend(f"• {item['text'][:180]}" for item in [i for i in criteria if i['mark'] == ' '][:3])
        return '\n'.join(lines)

    def _output(self, value):
        text = json.dumps(value, ensure_ascii=False)
        if len(text) <= 3000:
            return text
        return self._artifact(text) + '\nВыдержка: ' + text[:1000]

    def _artifact(self, text):
        revision = hashlib.sha256(text.encode()).hexdigest()
        folder = Path(self.db + '.artifacts')
        folder.mkdir(mode=0o700, exist_ok=True)
        artifact = folder / (revision + '.json')
        artifact.write_text(text, encoding='utf-8')
        artifact.chmod(0o600)
        return f'Артефакт: {artifact} revision sha256:{revision}'

    def _describe(self, item):
        assignment_id = item['id']
        latest = (item.get('instructions') or [item.get('instruction')])[-1]
        receipts = worker_receipts(self.db, assignment_id)
        acknowledged = latest and any(
            row['source'] == latest['source'] and row['instruction'] == latest['text']
            for row in receipts)
        summary = [f"{item['outcome']}\nПоручение {assignment_id}",
                   f"Сохранено: {item['created']}. Исполнитель: {item['executor']}."]
        if item.get('accepted'):
            summary.append(f"Поручение принято исполнителем: {item['accepted']['at']}.")
        if item.get('runs'):
            summary.append(f"Запуск подтверждён: {item['runs'][0]['run_id']}.")
        if latest:
            summary.append(f"Инструкция {latest['source']}: {latest['text']}")
            summary.append('Получено исполнителем.' if acknowledged else 'Получение этой инструкции пока не подтверждено.')
        if receipts:
            last = receipts[-1]
            summary.extend([f"Источник результата: {last['source']}", f"Результат: {last['result']}", f"Основание: {last['basis']}"])
        else:
            summary.append('Результат исполнителя пока не зарегистрирован.')
        full = '\n'.join(summary)
        if len(full) <= 2100:
            return full
        # Reserve a separate excerpt for every fact, including the result and its basis.
        excerpts = [line if len(line) <= 180 else line[:179] + '…' for line in summary]
        return '\n'.join(excerpts + [self._artifact(json.dumps(
            {'assignment': item, 'worker_receipts': receipts}, ensure_ascii=False))])


    def handle(self, channel, conversation_id, message_id, text, source, *, commands=False):
        with open(self.db + '.lock', 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            return self._handle(channel, conversation_id, message_id, text, source, commands)

    def _handle(self, channel, conversation_id, message_id, text, source, commands):
        with sqlite3.connect(self.db, timeout=30) as c:
            c.execute('BEGIN IMMEDIATE')
            row = c.execute('SELECT input,source,response FROM turns WHERE conversation=? AND channel=? AND message=?', (conversation_id, channel, message_id)).fetchone()
            if row:
                if row[:2] != (text, source):
                    raise ValueError('message key reused with different content')
                return row[2] if row[2] is not None else 'Исход обработки неизвестен; проверьте состояние поручения перед повтором.'
            c.execute('INSERT INTO turns VALUES (?,?,?,?,?,NULL)', (conversation_id, channel, message_id, text, source))
            c.commit()
            if text.startswith('/source '):
                reference = text[len('/source '):].strip()
                turn = c.execute('SELECT input FROM turns WHERE conversation=? AND source=? AND response IS NOT NULL ORDER BY rowid LIMIT 1',
                                 (conversation_id, reference)).fetchone()
                if turn:
                    confirmed = c.execute('SELECT assignment FROM decisions WHERE conversation=? AND source=?',
                                          (conversation_id, reference)).fetchone()
                    role = 'Подтверждение поручения ' + confirmed[0] if confirmed else 'Реплика владельца'
                    response = f'{role} ({reference}): {turn[0]}'
                    if len(response) > 3000:
                        response = self._output(response)
                else:
                    response = 'Источник не найден в этой беседе.'
                c.execute('UPDATE turns SET response=? WHERE conversation=? AND channel=? AND message=?',
                          (response, conversation_id, channel, message_id))
                c.commit()
                return response
            row = c.execute('SELECT native,pending FROM sessions WHERE conversation=?', (conversation_id,)).fetchone()
            native, pending_json = row if row else (None, None)
            pending = json.loads(pending_json) if pending_json else None
            # Keep only the recent tail from before the last handoff in subsequent prompts.
            history = c.execute("""
                SELECT channel,message,input,source,response FROM turns
                WHERE conversation=? AND response IS NOT NULL AND rowid>=coalesce((
                    SELECT t.rowid FROM turns t JOIN chat_continuity cc ON cc.conversation=t.conversation
                    WHERE t.conversation=? AND t.response IS NOT NULL AND t.rowid<=cc.boundary
                    ORDER BY t.rowid DESC LIMIT 1 OFFSET 3), 0)
                ORDER BY rowid DESC LIMIT 20""", (conversation_id, conversation_id)).fetchall()[::-1]
            history = [tuple(str(part)[:1000] for part in turn) for turn in history]
            try:
                assignments = [{k: item.get(k) for k in ('id', 'outcome', 'state')} for item in self._road('list')]
            except (subprocess.CalledProcessError, OSError):
                assignments = None
            context_row = c.execute('SELECT project,card FROM chat_context WHERE conversation=?', (conversation_id,)).fetchone()
            current_project, current_card = context_row if context_row else (None, None)
            # Migrate context from older conversations, where status was rendered directly.
            if not current_project:
                previous = c.execute("SELECT response FROM turns WHERE conversation=? AND response LIKE 'По локальной доске %' ORDER BY rowid DESC LIMIT 1", (conversation_id,)).fetchone()
                match = previous and re.match(r'^По локальной доске ([\w][\w.-]*):', previous[0])
                current_project = match[1] if match else None
            rotation = None
            audit = None
            previous_native = native
            selected_instruction = commands and text.startswith('/clarify ')
            if text.strip().split(maxsplit=1)[:1] == ['/status']:
                result = {'action': 'project_status', 'project': text.strip()[7:].strip()}
            elif text.strip().split(maxsplit=1)[:1] == ['/card']:
                result = {'action': 'card_details', 'card': text.strip()[5:].strip()}
            elif selected_instruction:
                selected = c.execute('SELECT assignment FROM chat_selection WHERE project=? AND conversation=?', (self.project, conversation_id)).fetchone()
                result = ({'action': 'propose_instruction', 'assignment_id': selected[0], 'note': text[len('/clarify '):].strip()}
                          if selected else {'action': 'reply', 'reply': 'Выберите поручение через /use.'})
            elif re.fullmatch(r'(?:confirm|подтверждаю) [0-9a-f]{8}', text.strip().lower()):
                result = {'action': 'confirm'}
            else:
                selected = c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_selection'").fetchone()
                selected = c.execute('SELECT assignment FROM chat_selection WHERE project=? AND conversation=?', (self.project, conversation_id)).fetchone() if selected else None
                model_context = {'history': history, 'pending': pending, 'source': source, 'channel': channel,
                                 'assignments': assignments, 'project': current_project, 'card': current_card,
                                 'selected_assignment': selected[0] if selected else None, 'reads': []}
                model_context['runtime'] = {
                    'role': 'Road-map Journal owner chat', 'harness': AGENT, 'model': MODEL, 'effort': EFFORT,
                    'host': platform.node(), 'os': platform.system(), 'kernel': platform.release(),
                    'distribution': os.getenv('WSL_DISTRO_NAME'), 'service_checkout': str(self.cli.parents[1]),
                    'channel': channel, 'bound_project': self.project, 'workspace': str(workspace_root()),
                    'workspace_access': 'read-only records', 'entry_points': ['README.md', 'START-HERE.md']}
                personal = getattr(self.model, 'personal', False)
                if personal:
                    model_context['runtime']['workspace_access'] = 'user permissions'
                if getattr(self.model, 'continuity_enabled', False):
                    audit = {'reason': 'first native session', 'model': MODEL, 'effort': EFFORT}
                if isinstance(self.model, CodexModel):
                    self.model.turn_usage.clear()
                rotation = prepare(c, conversation_id, self.model, native, model_context, self.progress, audit)
                if rotation:
                    model_context['handoff'] = json.loads(rotation[1])
                    model_context['history'] = history[-4:]
                    native = None
                elif personal and native:
                    delivered = set()
                    for turn_channel, turn_message, basis in c.execute(
                            'SELECT channel,message,basis FROM session_transitions WHERE conversation=? AND native=?',
                            (conversation_id, native)):
                        try:
                            details = json.loads(basis)
                            usage = details.get('usage', {})
                            if details.get('personal_reply') is True and all(
                                    type(usage.get(key)) is int and usage[key] >= 0
                                    for key in ('input_tokens', 'cached_input_tokens', 'output_tokens')):
                                delivered.add((turn_channel, turn_message))
                        except (TypeError, ValueError, AttributeError):
                            pass
                    model_context['history'] = [turn for turn in history if turn[:2] not in delivered]
                self.progress(f'✦ {MODEL_LABEL}{" · personal" if personal else ""} · обдумываю запрос')
                result, native = self.model(text, model_context, native)
                for read_index in range(8):
                    action = result.get('action')
                    value = None
                    if action == 'conversation_source':
                        ref = result.get('source')
                        original = c.execute(
                            'SELECT input,response FROM turns WHERE conversation=? AND source=? AND response IS NOT NULL ORDER BY rowid LIMIT 1',
                            (conversation_id, ref)).fetchone() if isinstance(ref, str) else None
                        value = {'owner': original[0][:3500], 'assistant': original[1][:3500], 'source': ref} if original else 'В этой беседе источник не найден.'
                    elif action in ('workspace_list', 'workspace_search', 'workspace_read', 'portfolio_status'):
                        try:
                            if action.startswith('workspace_'):
                                self.progress('📚 agent-workspace · ' + {'workspace_list': 'смотрю каталог', 'workspace_search': 'ищу записи', 'workspace_read': 'читаю запись'}[action])
                            value = self._portfolio_status() if action == 'portfolio_status' else lookup(action, result)
                        except (ValueError, OSError, subprocess.SubprocessError) as exc:
                            value = {'error': f'Записи недоступны ({type(exc).__name__}). Проверьте путь или уточните запрос.'}
                    elif action == 'host_capabilities':
                        self.progress('🧰 Проверяю skills и настройки MCP на хосте')
                        value = host_capabilities()
                    elif action == 'project_status':
                        name = result.get('project') or current_project
                        if name is None or (isinstance(name, str) and (name == current_project or name.casefold() in text.casefold() or name == Path(self.project).name)):
                            value = self._project_status(None if name == Path(self.project).name else name)
                            if value.startswith('По локальной доске '):
                                resolved = value.split('\n', 1)[0][len('По локальной доске '):-1]
                                if resolved != current_project:
                                    current_card = None
                                current_project = resolved
                    elif action == 'card_details':
                        card = result.get('card') or result.get('card_id') or current_card
                        if isinstance(card, str) and re.fullmatch(r'[\w]+(?:[.-][\w-]+)+', card) and (card == current_card or card.casefold() in text.casefold() or any(card.casefold() in str(read).casefold() for read in model_context['reads'])):
                            value = self._card_details(current_project if current_project != Path(self.project).name else None, card)
                            if not value.startswith('Не удалось'):
                                current_card = card
                    elif action in ('find', 'list'):
                        if not current_project or current_project == Path(self.project).name:
                            try:
                                value = self._road('find', result.get('query', '')) if action == 'find' else self._road('list')
                            except (OSError, subprocess.SubprocessError, ValueError, KeyError):
                                value = 'Не удалось прочитать данные поручений.'
                        else:
                            value = 'Поручения доступны только для подключённого проекта.'
                    elif action == 'show':
                        target = result.get('assignment_id') or (selected[0] if selected else None)
                        known = any(item['id'] == target for item in (assignments or []))
                        if current_project and current_project != Path(self.project).name:
                            value = 'Поручения доступны только для подключённого проекта.'
                        elif target and (target in text or (selected and target == selected[0]) or known):
                            try:
                                value = self._describe(self._road('show', target))
                            except (OSError, subprocess.SubprocessError, ValueError, KeyError):
                                value = 'Не удалось прочитать поручение.'
                    else:
                        break
                    if value is None:
                        result = {'action': 'reply', 'reply': 'Уточните проект, карточку или поручение.'}
                        break
                    encoded = json.dumps(value, ensure_ascii=False)
                    if len(encoded) > 8000:
                        value = encoded[:8000] + '…'
                    model_context['reads'].append({'action': action, 'result': value})
                    model_context.update(project=current_project, card=current_card, reads_remaining=7 - read_index)
                    self.progress(f'✦ {MODEL_LABEL} · готовлю ответ')
                    result, native = self.model(text, model_context, native)
                    if result.get('action') in ('propose', 'propose_instruction', 'confirm'):
                        result = {'action': 'reply', 'reply': 'Уточните действие отдельным сообщением.'}
                        break
                else:
                    if result.get('action') != 'reply':
                        result = {'action': 'reply', 'reply': 'Достигнут предел чтений; уточните вопрос.'}
                c.execute('INSERT INTO chat_context VALUES (?,?,?) ON CONFLICT(conversation) DO UPDATE SET project=excluded.project,card=excluded.card', (conversation_id, current_project, current_card))
            action, response = result.get('action', 'reply'), result.get('reply', '')
            if action in ('propose', 'propose_instruction') and current_project and current_project != Path(self.project).name:
                action, response = 'reply', 'Изменения доступны только в подключённом проекте.'
            if action in ('propose', 'propose_instruction'):
                if action == 'propose':
                    raw = result['assignment']
                    item = {key: raw[key] for key in ('outcome', 'executor', 'completion', 'cards', 'stage') if key in raw}
                    item['instruction'] = {'text': item['outcome'], 'source': source}
                    pending = {'kind': 'assignment', 'item': item}
                elif not selected_instruction and set(re.findall(r'(?<![\w-])a-[0-9a-f]{32}(?![\w-])', text)) != {result['assignment_id']}:
                    pending = None
                    response = 'Укажите ID поручения для уточнения.'
                else:
                    pending = {'kind': 'instruction', 'assignment_id': result['assignment_id'], 'note': result['note'], 'source': source}
                if pending:
                    pending['token'] = hashlib.sha256((conversation_id + '\0' + channel + '\0' + message_id).encode()).hexdigest()[:8]
                    if pending['kind'] == 'assignment':
                        details = pending['item']
                        scope = details.get('stage') or ', '.join(details.get('cards', []))
                        preview = (f"Работа: {details['outcome']}\nКарточки или этап: {scope}\n"
                                   f"Исполнитель: {details['executor']}\nГотово, когда: {details['completion']}")
                    else:
                        target = pending['assignment_id']
                        title = next((a['outcome'] for a in (assignments or []) if a['id'] == target), None)
                        preview = f"Уточнение к {title or target}: {pending['note']}"
                    response = (self._output(preview) if len(preview) > 2500 else preview)
                    response += '\nПодтвердите: подтверждаю ' + pending['token']
            elif action == 'project_status':
                name = result.get('project') or current_project
                response = self._project_status(None if name == Path(self.project).name else name)
                if response.startswith('По локальной доске '):
                    resolved = response.split('\n', 1)[0][len('По локальной доске '):-1]
                    c.execute('INSERT OR REPLACE INTO chat_context VALUES (?,?,?)',
                              (conversation_id, resolved, current_card if resolved == current_project else None))
            elif action == 'card_details':
                card = result.get('card', '')
                if isinstance(card, str) and re.fullmatch(r'[\w]+(?:[.-][\w-]+)+', card) and card.casefold() in text.casefold():
                    response = self._card_details(current_project if current_project != Path(self.project).name else None, card)
                    project = current_project
                    if not response.startswith('Не удалось'):
                        c.execute('INSERT INTO chat_context VALUES (?,?,?) ON CONFLICT(conversation) DO UPDATE SET project=excluded.project,card=excluded.card', (conversation_id, project, card))
                else:
                    response = 'Укажите номер карточки, например /card P5.18.'
            elif action == 'confirm' and pending and text.strip().lower() in ('confirm ' + pending['token'], 'подтверждаю ' + pending['token']):
                if pending['kind'] == 'instruction':
                    saved = self._road('instruct', pending['assignment_id'], '--by', 'owner', '--source', pending['source'], '--note', pending['note'])
                else:
                    item = pending['item']
                    # roadctl derives its stable ID from the proposal and source.
                    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8') as f:
                        json.dump(item, f, ensure_ascii=False)
                        f.flush()
                        saved = self._road('save', f.name, '--by', 'owner')
                c.execute('INSERT OR IGNORE INTO decisions VALUES (?, ?, ?, ?)',
                          (conversation_id, pending['token'], saved['id'], source))
                if commands:
                    response = (f"Уточнение сохранено для «{saved['outcome']}». Получение можно проверить в карточке поручения."
                                if pending['kind'] == 'instruction' else f"Поручение сохранено: {saved['outcome']}. Исполнитель: {saved['executor']}.")
                else:
                    response = self._output(saved)
                pending = None
            elif action == 'confirm':
                response = 'Подтверждение не совпало с текущим предложением и его кодом.'
            if len(response) > 3000:
                response = self._output(response)
            if audit is not None:
                if isinstance(self.model, CodexModel):
                    usages = self.model.turn_usage
                    audit['usage'] = {key: (sum(usage[key] for usage in usages)
                                            if usages and all(isinstance(usage, dict) and type(usage.get(key)) is int
                                                              and usage[key] >= 0 for usage in usages) else None)
                                      for key in ('input_tokens', 'cached_input_tokens', 'output_tokens')}
                    if personal and result.get('action') == 'reply' and response == result.get('reply'):
                        audit['personal_reply'] = True
                mode = 'handoff' if rotation else ('resume' if previous_native else 'start')
                c.execute('INSERT INTO session_transitions VALUES (?,?,?,?,?,?,?)',
                          (conversation_id, channel, message_id, previous_native, native, mode, json.dumps(audit)))
            if rotation:
                c.execute('INSERT INTO chat_continuity VALUES (?,?,?) ON CONFLICT(conversation) DO UPDATE SET boundary=excluded.boundary,handoff=excluded.handoff', (conversation_id, *rotation))
            c.execute('INSERT INTO sessions VALUES (?,?,?) ON CONFLICT(conversation) DO UPDATE SET native=excluded.native,pending=excluded.pending', (conversation_id, native, json.dumps(pending, ensure_ascii=False) if pending else None))
            c.execute('UPDATE turns SET response=? WHERE conversation=? AND channel=? AND message=?', (response, conversation_id, channel, message_id))
            c.commit()
            return response
