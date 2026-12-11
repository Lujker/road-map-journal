"""Durable conversation turns shared by local chat adapters."""
import fcntl
import hashlib
import json
import re
import sqlite3
import subprocess
import tempfile

from worker import bind_project, status as worker_receipts
from pathlib import Path


class Engine:
    def __init__(self, db, project, model):
        self.db, self.project, self.model = str(Path(db).resolve()), str(Path(project).resolve()), model
        bind_project(self.db, self.project)
        self.cli = Path(__file__).resolve().parents[2] / 'scripts' / 'roadctl.mjs'
        with sqlite3.connect(self.db) as c:
            c.executescript('''CREATE TABLE IF NOT EXISTS turns (conversation TEXT, channel TEXT, message TEXT, input TEXT, source TEXT, response TEXT, PRIMARY KEY(conversation,channel,message));
            CREATE TABLE IF NOT EXISTS sessions (conversation TEXT PRIMARY KEY, native TEXT, pending TEXT);
            CREATE TABLE IF NOT EXISTS decisions (conversation TEXT, proposal TEXT, assignment TEXT, source TEXT, PRIMARY KEY(conversation, proposal));''')

    def _road(self, *args):
        result = subprocess.run(['node', str(self.cli), 'assignment', *args], cwd=self.project, text=True, capture_output=True, check=True)
        return json.loads(result.stdout)

    def _project_status(self, name):
        if not isinstance(name, str) or not re.fullmatch(r'[\w][\w.-]{0,127}', name):
            return 'Укажите имя проекта, например /status akv-vpn.'
        result = subprocess.run(
            ['node', str(self.cli), '--project', name, 'project', 'snapshot',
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
            lines.append(paragraphs[0][:420])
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
            history = c.execute('SELECT channel,message,input,source,response FROM turns WHERE conversation=? AND response IS NOT NULL ORDER BY rowid DESC LIMIT 20', (conversation_id,)).fetchall()[::-1]
            history = [tuple(str(part)[:1000] for part in turn) for turn in history]
            try:
                assignments = [{k: item.get(k) for k in ('id', 'outcome', 'state')} for item in self._road('list')]
            except (subprocess.CalledProcessError, OSError):
                assignments = None
            status_query = re.fullmatch(
                r'(?:какой\s+|покажи\s+)?статус\s+(?:по\s+)?проект[уа]\s+'
                r'[«"]?([\w][\w.-]*?)[»"]?(?:\s+сейчас)?[?!.]*', text.strip(), re.I)
            card_query = re.fullmatch(
                r'(?:/card\s+|(?:(?:а\s+)?(?:можешь\s+)?(?:расскажи\s+)?(?:подробнее|поподробнее)'
                r'(?:\s+(?:про|о))?|покажи(?:\s+карточку)?)\s+)([\w]+(?:[.-][\w-]+)+)[?!.]*', text.strip(), re.I)
            selected_instruction = commands and text.startswith('/clarify ')
            if text.strip().split(maxsplit=1)[:1] == ['/status']:
                result = {'action': 'project_status', 'project': text.strip()[7:].strip()}
            elif status_query:
                result = {'action': 'project_status', 'project': status_query[1]}
            elif card_query:
                result = {'action': 'card_details', 'card': card_query[1].rstrip('.')}
            elif selected_instruction:
                selected = c.execute('SELECT assignment FROM chat_selection WHERE project=? AND conversation=?', (self.project, conversation_id)).fetchone()
                if selected:
                    result = {'action': 'propose_instruction', 'assignment_id': selected[0], 'note': text[len('/clarify '):].strip()}
                else:
                    result = {'action': 'reply', 'reply': 'Выберите поручение через /use.'}
            elif commands and re.fullmatch(r'(?:confirm|подтверждаю) [0-9a-f]{8}', text.strip().lower()):
                result = {'action': 'confirm'}
            else:
                result, native = self.model(text, {'history': history, 'pending': pending, 'source': source, 'channel': channel, 'assignments': assignments}, native)
            action, response = result.get('action', 'reply'), result.get('reply', '')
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
                name = result.get('project')
                if isinstance(name, str) and name and re.search(r'(?<![\w.-])' + re.escape(name) + r'(?![\w-])', text, re.I):
                    response = self._project_status(name)
                else:
                    response = 'Для сводки укажите имя проекта: /status ИМЯ.'
            elif action == 'card_details':
                card = result.get('card', '')
                if isinstance(card, str) and re.fullmatch(r'[\w]+(?:[.-][\w-]+)+', card) and card.casefold() in text.casefold():
                    previous = c.execute(
                        "SELECT input,response FROM turns WHERE conversation=? AND response LIKE 'По локальной доске %' ORDER BY rowid DESC LIMIT 1",
                        (conversation_id,)).fetchone()
                    match = previous and re.match(r'^По локальной доске ([\w][\w.-]*):\n', previous[1])
                    project = match[1] if match else None
                    explicit = re.search(r'\bпроект(?:а|е|у)?\s+[«"]?([\w][\w.-]*)', text, re.I)
                    if explicit:
                        project = explicit[1].rstrip('.')
                    response = self._card_details(project, card)
                else:
                    response = 'Укажите номер карточки, например /card P5.18.'
            elif action == 'find':
                found = self._road('find', result['query'])['matches']
                response = ('\n'.join(f"{item['id']} — {item['title']}" for item in found[:10])
                            or 'На текущей доске совпадений по описанию нет.')
            elif action == 'show':
                assignment_id = result.get('assignment_id')
                if not assignment_id:
                    items = self._road('list')
                    assignment_id = items[0]['id'] if len(items) == 1 else None
                if not assignment_id or (result.get('assignment_id') and assignment_id not in text):
                    response = 'Укажите ID поручения.'
                else:
                    item = self._road('show', assignment_id)
                    response = self._describe(item)
                    decision = c.execute(
                        'SELECT source FROM decisions WHERE conversation=? AND assignment=? ORDER BY rowid DESC LIMIT 1',
                        (conversation_id, assignment_id)).fetchone()
                    if decision:
                        response = f'Подтверждение владельца: {decision[0]}\n' + response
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
            c.execute('INSERT INTO sessions VALUES (?,?,?) ON CONFLICT(conversation) DO UPDATE SET native=excluded.native,pending=excluded.pending', (conversation_id, native, json.dumps(pending, ensure_ascii=False) if pending else None))
            c.execute('UPDATE turns SET response=? WHERE conversation=? AND channel=? AND message=?', (response, conversation_id, channel, message_id))
            c.commit()
            return response
