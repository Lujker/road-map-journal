import { isDeepStrictEqual } from 'node:util';
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { findBoard, workspaceBoards, workspaceRoots } from './roadctl.mjs';
import { valid } from '../examples/observe/rmj.mjs';

import { fingerprint, readInstalledJson } from './roadctl/fingerprint.mjs';
import { launcherTarget } from './roadctl/doctor-checks.mjs';
import { syncLauncher, syncRoadctl } from './update-installed.mjs';

export const wakeSources = { openclaw: 'native', hermes: 'hermes', codex: 'timer', dsh: 'timer', claude: 'timer', cli: 'timer' };

const home = homedir();
const bridge = join(home, '.local/bin/social-mcp-hub-bridge');

export function readerName(name) {
  if (name === undefined) return 'reader';
  if (!/^[a-z][a-z0-9-]{0,23}$/.test(name)) throw Error('Invalid Hub reader name');
  return 'reader-' + name;
}

export function preparedReader(directory, name) {
  const file = join(directory, 'hub-' + readerName(name) + '.json');
  const stat = regular(file);
  if (!stat || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.mode & 0o077) throw Error('Invalid reader file');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const client = readerConfig(new URL(saved.env.SOCIAL_MCP_URL).port || '80', name);
  if (!isDeepStrictEqual(saved, client)) throw Error('Invalid reader settings');
  return client;
}

function regular(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && realpathSync(path) === path) return stat;
  } catch { /* Optional local component. */ }
}

export function readerConfig(port = '18880', name) {
  const profile = readerName(name);
  const key = join(home, '.config/social-mcp-hub', profile + '-token');
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error('Invalid Hub port');
  const token = regular(key);
  if (!regular(bridge)?.size || !token || token.nlink !== 1 || token.uid !== process.getuid() || (token.mode & 0o077) || token.size < 32)
    throw Error('Install the local Hub bridge and a private reader-token first.');
  return { command: process.execPath, args: [bridge, '--reader'], env: {
    SOCIAL_MCP_TOKEN_FILE: key, SOCIAL_MCP_URL: 'http://127.0.0.1:' + port + '/profiles/' + profile + '/mcp',
  } };
}

// Both a standalone installation and a role use this exact integrity check.
export function roadctlPlan(tasksProject) {
  const helper = join(home, '.local/share/road-map-journal/roadctl.mjs');
  const launcher = syncLauncher(home, helper, { apply: false });
  if (launcher.action !== 'install' && launcherTarget(launcher.file, home) !== helper) throw Error('Existing roadctl launcher differs. Review scripts/update-installed.mjs --roadctl.');
  const install = !existsSync(helper);
  if (install && ['roadctl.mjs', 'roadctl', 'installed.json'].some(file => lstatSync(join(dirname(helper), file), { throwIfNoEntry: false })))
    throw Error('Partial roadctl installation. Review scripts/update-installed.mjs --roadctl.');
  if (!install) {
    if (tasksProject && !['task-list', 'task-schedules'].every(name => existsSync(join(dirname(helper), 'roadctl', name + '.mjs'))))
      throw Error('Update roadctl before enabling /tasks.');
    accessSync(helper, constants.R_OK);
    const lib = dirname(helper);
    if (readInstalledJson(lib)?.sha !== fingerprint(lib).sha) throw Error('Check roadctl files with ./atlas doctor or scripts/update-installed.mjs --roadctl.');
  }
  if (launcher.action !== 'install') accessSync(launcher.file, constants.X_OK);
  return {
    roadctl: install ? 'install' : 'reuse', launcher: launcher.action === 'install' ? 'install' : 'reuse', hint: launcher.hint,
    installTools() {
      if (install) syncRoadctl(home, join(import.meta.dirname, 'roadctl.mjs'));
      if (launcher.action === 'install') syncLauncher(home, helper);
    },
  };
}

// The same resolution rules apply to a standalone server and a role.
export function projectBinding(path, selectedBoard) {
  const root = realpathSync(path);
  if (!statSync(root).isDirectory()) throw Error('Expected a project directory');
  const board = findBoard(root);
  if (!board) throw Error('No RMJ board for ' + root + '. Check roadctl where or omit --root for assistant.');
  if (selectedBoard && board !== selectedBoard) throw Error('Project selection conflicts with roadctl where. Check the board mapping.');
  const project = basename(dirname(board));
  const workspace = dirname(dirname(dirname(board)));
  if (!valid(project) || join(workspace, 'projects', project, 'board') !== realpathSync(board))
    throw Error('Choose a project in a central RMJ workspace');
  return { root, board, project, workspace };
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
  const readerNames = [];
  const hub = join(home, '.config/social-mcp-hub');
  try {
    if (realpathSync(hub) === hub) for (const file of readdirSync(hub).sort()) {
      const match = /^reader-([a-z][a-z0-9-]{0,23})-token$/.exec(file);
      if (!match) continue;
      try {
        readerConfig(undefined, match[1]);
        readerNames.push(match[1]);
      } catch { /* Ignore unprepared profiles. */ }
    }
  } catch { /* Hub is optional. */ }
  return { projects, readerFiles, readerNames };
}

export async function guide(available, choices, prepare, preset, tools) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  async function ask(prompt) {
    process.stderr.write(prompt + ' ');
    const line = await lines.next();
    if (line.done) throw Error('Setup cancelled.');
    return line.value.trim();
  }
  try {
    let name = preset?.role;
    const values = {};
    if (preset) {
      console.error('Шаблон Atlas · ' + name + ' · ' + preset.level);
      if (preset.workHours) console.error('Рабочие часы · ' + preset.workHours);
      if (preset.quietHours) console.error('Тишина · ' + preset.quietHours);
      values.level = preset.level;
      values['work-hours'] = preset.workHours;
      values['quiet-hours'] = preset.quietHours;
    } else {
      if (process.stdin.isTTY) console.error('Можно начать без профиля. Режимы работы — ./atlas try · программы и браузер — ./atlas clients');
      const role = await ask('Начало [0 только доски RMJ / 1 помощник / 2 сотрудник / 3 координатор, Enter — 1]') || '1';
      if (role === '0') {
        const plan = tools(false);
        console.error('Только roadctl для работы с досками. Без профиля агента, таймера и изменения проектов.');
        console.error(plan.roadctl === 'install' ? 'Установка в ~/.local/share/road-map-journal.' : 'Будет использован установленный roadctl.');
        if (plan.launcher === 'install') console.error('Запуск через ~/.local/bin/roadctl.');
        const apply = /^(да|yes|y)$/i.test(await ask('Подготовить инструменты? [да/нет, Enter — нет]'));
        const result = apply ? tools(true) : plan;
        if (!process.stdout.isTTY) return result;
        if (apply && result.hint) console.log(result.hint);
        return console.log(apply ? 'Готово. В каталоге проекта выполните roadctl where.' : 'Файлы не изменены.');
      }
      if (!/^[123]$/.test(role)) throw Error('Choose a mode from 0 to 3.');
      name = ['assistant', 'employee', 'coordinator'][Number(role) - 1];
    }
    const { projects, readerFiles } = choices;
    for (const [i, p] of projects.entries()) console.error((i + 1) + '. ' + p.project + '  ' + JSON.stringify(p.root));
    const automatic = name !== 'assistant';
    const currentProject = automatic && (!preset || preset.level === 'authorized');
    const selected = await ask('Проект — номер или путь' +
      (currentProject ? ' [Enter — текущая папка для фоновой работы]' : ' [Enter — без проекта]'));
    if (selected) {
      if (/^\d+$/.test(selected)) {
        const match = projects[Number(selected) - 1];
        if (!match) throw Error('Unknown project number.');
        values.root = [match.root];
        values.selectedBoard = match.board;
      } else values.root = [selected];
    }
    const custom = /^(да|yes|y)$/i.test(await ask('Настроить инициативу и часы? [Enter — оставить как есть]'));
    if (custom) {
      const mode = await ask('Режим [1 по запросу / 2 предлагать' + (automatic ? ' / 3 выполнять разрешённое' : '') + ']');
      if (mode && !/^[123]$/.test(mode)) throw Error('Unknown initiative level.');
      if (mode) values.level = ['manual', 'suggest', 'authorized'][Number(mode) - 1];
      if (!automatic && values.level === 'authorized') throw Error('Choose an employee or coordinator for scheduled work.');
    }
    const scheduled = automatic && (!values.level || values.level === 'authorized');
    const hosts = available.filter(host => Object.hasOwn(wakeSources, host));
    if (scheduled && (hosts.length > 1 || hosts.some(host => wakeSources[host] !== 'timer')))
      values.host = await ask('Оболочка [' + hosts.join(' / ') + ' / cli, Enter — ' + hosts[0] + ']') || hosts[0];
    if (scheduled && name === 'employee') values.machine = await ask('Среда рутин [Enter — ' + hostname() + ']') || hostname();
    async function hours(label, current) {
      const hint = current ? 'оставить, - убрать' : 'без ограничений';
      const answer = await ask(label + ' [Enter — ' + hint + ']');
      return answer === '-' ? undefined : answer || current;
    }
    if (custom && scheduled)
      values['work-hours'] = await hours('Рабочие часы, например mon-fri 09:00-18:00 tz=Europe/Moscow', preset?.workHours);
    if (custom && values.level !== 'manual')
      values['quiet-hours'] = await hours('Тишина для оповещений Atlas Control, например daily 22:00-08:00', preset?.quietHours);
    values.goal = await ask('Главная цель одной строкой, без секретов [Enter — пропустить]');
    if (choices.readerNames?.length) {
      const profiles = [...(readerFiles ? ['reader'] : []), ...choices.readerNames.map(readerName)];
      const profile = await ask('Профиль Hub (' + profiles.join(', ') + '). Проверьте права в Hub. [Enter — пропустить]');
      if (profile) {
        if (!profiles.includes(profile)) throw Error('Choose a listed reader profile.');
        values['hub-reader'] = true;
        if (profile !== 'reader') values['reader-name'] = profile.slice(7);
      }
    } else if (readerFiles) values['hub-reader'] = /^(да|yes|y)$/i.test(await ask('Подключить Hub reader? Проверьте права в Hub, профиль может видеть все чаты аккаунта. [да/нет, Enter — нет]'));
    const plan = prepare(name, values);
    const { behavior, projects: selectedProjects, machine, workspace } = plan.config;
    const initiative = { manual: 'по запросу', suggest: 'предлагать', authorized: 'выполнять разрешённое' };
    const trigger = { off: 'без фоновых проверок', native: 'планировщик OpenClaw', hermes: 'расписание Hermes без модели', timer: 'системный таймер' };
    console.error('Atlas · ' + plan.role + ' · ' + initiative[behavior.level] + ' · ' + trigger[plan.source]);
    if (workspace) console.error('Рабочее пространство · ' + JSON.stringify(workspace));
    for (const [project, settings] of Object.entries(selectedProjects))
      console.error(project + ' · ' + JSON.stringify(settings.root));
    if (machine) console.error('Среда рутин · ' + machine);
    if (behavior.workHours && scheduled) console.error('Рабочие часы · ' + behavior.workHours);
    if (behavior.quietHours && behavior.level !== 'manual') console.error('Тишина · ' + behavior.quietHours);
    console.error(JSON.stringify(plan.directory) + ' — ' + plan.files.join(', '));
    if (plan.roadctl === 'install') console.error('Будет установлен roadctl.');
    for (const warning of plan.warnings) console.error(warning);
    if (plan.existingTimers.length) console.error('Проверьте прежние таймеры перед активацией — ' + plan.existingTimers.join(', '));
    const confirmed = /^(да|yes|y)$/i.test(await ask('Подготовить эти файлы без активации? [да/нет, Enter — нет]'));
    const result = confirmed ? prepare(name, { ...values, apply: true }) : plan;
    if (!process.stdout.isTTY) return result;
    if (!confirmed) return console.log('Отменено. Файлы не изменены.');
    console.log('Файлы готовы. Откройте profile.md в своей агентной оболочке.');
    if (Object.keys(selectedProjects).length === 1) {
      console.log('Чтобы дать своему агенту чтение доски, начните с ./atlas mcp --project ' + Object.keys(selectedProjects)[0]);
      console.log('Подключение без изменения настроек клиента — ./atlas connect mcp после подготовки.');
    }
    if (scheduled) console.log('Мастер не менял расписание. Перед активацией проверьте прежние запуски.');
    if (plan.source === 'hermes') console.log('Для Hermes используйте atlas-rmj.sh в задании cron с --no-agent.');
    if (values['hub-reader']) console.log('Проверьте доступные операции профиля ' + readerName(values['reader-name']) + ' в выбранной оболочке.');
    else if (workspace) console.log('Первое поручение — изучи доску RMJ и предложи один следующий шаг.');
    else console.log('Первое поручение — помоги составить короткий план по моей цели.');
  } finally { input.close(); }
}
