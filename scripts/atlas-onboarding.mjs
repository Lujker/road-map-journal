import { lstatSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { workspaceBoards, workspaceRoots } from './roadctl.mjs';
import { valid } from '../examples/observe/rmj.mjs';

const home = homedir();
const bridge = join(home, '.local/bin/social-mcp-hub-bridge');
const key = join(home, '.config/social-mcp-hub/reader-token');

function regular(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && realpathSync(path) === path) return stat;
  } catch { /* Optional local component. */ }
}

export function readerConfig(port = '18880') {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('Invalid Hub port');
  const token = regular(key);
  if (!regular(bridge)?.size || !token || token.uid !== process.getuid() || (token.mode & 0o077) || token.size < 32)
    throw Error('Install the local Hub bridge and a private reader-token first.');
  return { command: process.execPath, args: [bridge, '--reader'], env: {
    SOCIAL_MCP_TOKEN_FILE: key, SOCIAL_MCP_URL: 'http://127.0.0.1:' + port + '/profiles/reader/mcp',
  } };
}

export function discover() {
  const workspace = workspaceRoots()[0];
  const projects = [];
  if (workspace) {
    for (const board of workspaceBoards(workspace)) {
      if (!valid(board.name)) continue;
      for (const name of [board.name, ...board.match]) {
        if (!valid(name)) continue;
        const root = join(dirname(workspace), name);
        if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
        projects.push({ project: board.name, root, board: board.dir });
        break;
      }
    }
  }
  let readerFiles = false;
  try { readerFiles = Boolean(readerConfig()); } catch { /* Reader is optional. */ }
  return { projects, readerFiles };
}

export async function guide(available, choices, prepare) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  async function ask(prompt) {
    process.stderr.write(prompt + ' ');
    const line = await lines.next();
    if (line.done) throw Error('Setup cancelled.');
    return line.value.trim();
  }
  try {
    const role = await ask('Роль [1 помощник / 2 сотрудник / 3 координатор, Enter — 1]') || '1';
    if (!/^[123]$/.test(role)) throw Error('Choose a role from 1 to 3.');
    const name = ['assistant', 'employee', 'coordinator'][Number(role) - 1];
    const values = {};
    const { projects, readerFiles } = choices;
    for (const [i, p] of projects.entries()) console.error((i + 1) + '. ' + p.project + '  ' + JSON.stringify(p.root));
    const selected = await ask('Проект — номер или путь' + (name === 'assistant' ? ' [Enter — без проекта]' : ' [Enter — текущая папка для фоновой работы]'));
    if (selected) {
      if (/^\d+$/.test(selected)) {
        const match = projects[Number(selected) - 1];
        if (!match) throw Error('Unknown project number.');
        values.root = [match.root];
        values.selectedBoard = match.board;
      } else values.root = [selected];
    }
    const automatic = name !== 'assistant';
    const custom = /^(да|yes|y)$/i.test(await ask('Настроить инициативу и часы? [Enter — оставить настройки роли]'));
    if (custom) {
      const mode = await ask('Режим [1 по запросу / 2 предлагать' + (automatic ? ' / 3 выполнять разрешённое' : '') + ']');
      if (mode && !/^[123]$/.test(mode)) throw Error('Unknown initiative level.');
      values.level = mode ? ['manual', 'suggest', 'authorized'][Number(mode) - 1] : undefined;
      if (!automatic && values.level === 'authorized') throw Error('Choose an employee or coordinator for scheduled work.');
    }
    const scheduled = automatic && (!values.level || values.level === 'authorized');
    if (scheduled && available.includes('openclaw'))
      values.host = await ask('Источник пробуждения [openclaw / cli, Enter — openclaw]') || 'openclaw';
    if (scheduled && name === 'employee') values.machine = await ask('Среда рутин [Enter — ' + hostname() + ']') || hostname();
    if (custom && scheduled) values['work-hours'] = await ask('Рабочие часы, например mon-fri 09:00-18:00 tz=Europe/Moscow [Enter — без ограничений]') || undefined;
    if (custom && values.level !== 'manual') values['quiet-hours'] = await ask('Тишина для оповещений Atlas Control, например daily 22:00-08:00 [Enter — без ограничений]') || undefined;
    values.goal = await ask('Главная цель одной строкой, без секретов [Enter — пропустить]');
    if (readerFiles) values['hub-reader'] = /^(да|yes|y)$/i.test(await ask('Подготовить чтение всех чатов аккаунта Hub reader? [да/нет, Enter — нет]'));
    const plan = prepare(name, values);
    console.error('Atlas · ' + plan.role + ' · ' + plan.host + ' · ' + plan.source);
    console.error(JSON.stringify(plan.directory) + ' — ' + plan.files.join(', '));
    if (plan.roadctl === 'install') console.error('Будет установлен roadctl.');
    if (plan.config.workspace || custom) console.error(JSON.stringify(plan.config, null, 2));
    for (const warning of plan.warnings) console.error(warning);
    if (plan.existingTimers.length) console.error('Проверьте прежние таймеры перед активацией — ' + plan.existingTimers.join(', '));
    if (!/^(да|yes|y)$/i.test(await ask('Подготовить эти файлы без активации? [да/нет, Enter — нет]'))) return plan;
    return prepare(name, { ...values, apply: true });
  } finally { input.close(); }
}
