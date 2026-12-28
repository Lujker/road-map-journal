#!/usr/bin/env node
// Prepare one private installation. Only the owner activates the chosen trigger.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { discover, guide, preparedReader, projectBinding, readerConfig, readerName, roadctlPlan, wakeSources } from './atlas-onboarding.mjs';
import { boardRequires, compareVersions, parseHours } from './roadctl.mjs';
import { clientConnections, maintain } from './atlas-maintain.mjs';
import { inspectAtlas } from './atlas-health.mjs';
import { needsBoardVersion } from './roadctl/supervise.mjs';
import { readConductor } from './roadctl/launch.mjs';
import { executable } from '../examples/observe/host.mjs';
import { checkService, valid, validateBehavior } from '../examples/observe/rmj.mjs';

const roles = {
  assistant: 'Help on request. Suggest a useful next step and use the host for reminders.',
  employee: 'Follow the agreed recurring duties. Report exceptions and ask before expanding scope.',
  coordinator: 'Use RMJ to check project status, advance authorized work and surface owner decisions.',
};
const clients = Object.keys(wakeSources).filter(name => name !== 'cli');
const usage = `./atlas
./atlas try ["запрос"]  (предварительный выбор режима без запуска)
./atlas clients [--json]
./atlas tools [--apply]  (roadctl only, no profile or schedule)
./atlas browser doctor [--mcp] | install [--mcp] | search QUERY [web|wiki|github] | open URL | mcp
./atlas doctor
./atlas tasks
./atlas repair [--apply]
./atlas update [--from PREVIOUS_CHECKOUT] [--apply]
./atlas remove [--apply]
./atlas mcp (--root DIR | --project NAME) [--apply]
./atlas control PLUGIN_DIR PROJECT PROFILE [--stage]
./atlas connect ${clients.join('|')}|mcp browser [--undo] [--apply] [--json]
./atlas connect mcp [--reader [--reader-name NAME] | --extension NAME]  (print JSON only)
./atlas connect ${clients.join('|')} --list-extensions
./atlas connect ${clients.join('|')} [--reader [--reader-name NAME]] [--undo] [--apply] [--json]
./atlas connect ${clients.join('|')} --extension NAME [--tool TOOL ...] [--undo] [--apply] [--json]
./atlas reply --board DIR --assignment ID --status
./atlas draft [--reader-name NAME] bind CONNECTOR | check | verify ID | status | pause | resume
./atlas reply [--reader-name NAME] --board DIR --assignment ID --max CONNECTOR (--link MESSAGE_ID [--days 1..30] | --message MESSAGE_ID)
./atlas reply [--reader-name NAME] --board DIR --assignment ID --telegram CONNECTOR --link MESSAGE_ID [--days 1..30]
./atlas reply [--reader-name NAME] --board DIR --assignment ID --telegram CONNECTOR --message MESSAGE_ID [--record]
./atlas reply [--reader-name NAME] --routine --assignment ID (--telegram CONNECTOR | --max CONNECTOR) --message MESSAGE_ID
./atlas hub CHECKOUT [--source URL --commit SHA] [--apply]
./atlas decisions list|history|preview|apply BOARD [ID|BASE]
./atlas recommend REGISTRY.json NEED.json OBSERVATIONS.json
./atlas backup export FILE | import FILE SHA256 NEW_PRESET [--apply]
./atlas --guide [--preset FILE]
./atlas --discover
./atlas --export-preset
./atlas ROLE --export-preset [BEHAVIOR]
./atlas [ROLE] [--preset FILE] [BEHAVIOR] [--root DIR ...] [--host ${clients.join('|')}|cli] [--machine NAME] [--tasks-project NAME] [--goal TEXT] [--hub-reader [--reader-name NAME] [--hub-port PORT]] [--apply]
ROLE = assistant | employee | coordinator
BEHAVIOR = [--level manual|suggest|authorized] [--work-hours HOURS] [--quiet-hours HOURS]`;
const home = homedir();
const directory = join(home, '.config/road-map-journal/atlas');
const json = obj => JSON.stringify(obj, null, 2) + '\n';
const example = file => readFileSync(new URL('../examples/' + file, import.meta.url), 'utf8');

function projectConfig(roots, source, role, machine, selectedBoard, warnings) {
  const config = { projects: Object.create(null) };
  for (const path of roots) {
    const { root, board, project, workspace } = projectBinding(path, selectedBoard);
    if ((config.workspace && workspace !== config.workspace) || Object.hasOwn(config.projects, project))
      throw Error('Choose distinct projects in one central RMJ workspace');
    config.workspace = workspace;
    config.projects[project] = { root };
    if (role === 'employee' && source !== 'off') {
      const configFile = JSON.parse(readFileSync(join(board, 'config.json'), 'utf8'));
      const reason = needsBoardVersion({ boardRequires, compareVersions }, { config: configFile });
      if (reason) warnings.push(project + ' · ' + reason);
      config.projects[project].wake = source;
    }
  }
  if (source === 'off') return config;
  if (role === 'employee') {
    config.machine = machine ?? hostname();
    if (!valid(config.machine)) throw Error('Invalid routine environment, set --machine');
  }
  if (role === 'coordinator') {
    const setup = readConductor({ HOME: home, PATH: process.env.PATH });
    if (setup.state !== 'ok') throw Error(setup.reason + '. Configure the RMJ conductor first.');
    const { service, profiles } = setup.conductor;
    checkService(config, service);
    if (!service.profile || !Object.hasOwn(profiles ?? {}, service.profile)) throw Error('Set a valid service.profile in conductor.json');
    config.initiative = source;
  }
  return config;
}

function behaviorFor(role, values) {
  const level = values.level ?? (role === 'assistant' ? 'suggest' : 'authorized');
  const behavior = { version: 1, role, level };
  if (values['work-hours'] !== undefined) behavior.workHours = values['work-hours'];
  if (values['quiet-hours'] !== undefined) behavior.quietHours = values['quiet-hours'];
  return validateBehavior(behavior, parseHours);
}

function readPreset(path) {
  const file = lstatSync(path);
  if (!file.isFile() || file.size > 4096) throw Error('Expected a small Atlas preset file');
  return validateBehavior(JSON.parse(readFileSync(path, 'utf8')), parseHours);
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    host: { type: 'string' }, root: { type: 'string', multiple: true }, machine: { type: 'string' },
    update: { type: 'boolean' }, remove: { type: 'boolean' }, from: { type: 'string' },
    doctor: { type: 'boolean' }, repair: { type: 'boolean' },
    guide: { type: 'boolean' }, discover: { type: 'boolean' }, goal: { type: 'string' },
    'tasks-project': { type: 'string' }, 'hub-reader': { type: 'boolean' }, 'reader-name': { type: 'string' }, 'hub-port': { type: 'string' },
    preset: { type: 'string' }, 'export-preset': { type: 'boolean' }, level: { type: 'string' },
    'work-hours': { type: 'string' }, 'quiet-hours': { type: 'string' },
    ...(process.argv[2]==='clients' && {json:{type:'boolean'}}),
    apply: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  if (process.platform !== 'linux' || Number(process.versions.node.split('.')[0]) < 24) throw Error('Requires Linux or WSL and Node 24+');
  if (positionals[0]==='try') {
    const text=positionals[1]?.trim();
    if (Object.keys(values).length || positionals.length>2 || (positionals.length===2 && (!text || text.length>4000)))
      throw Error('Используйте ./atlas try "Проверь статус задачи"');
    // Let the same policy used in a real conversation classify the request.
    // No dispatch, config, history, executable probe or model is needed.
    const { initialMode } = await import('../examples/observe/assignment.mjs');
    const meaning={
      chat:'Разговор. Ответ или уточнение без запуска работы.',
      quick:'Быстрый ответ. Достаточно проверить факты или статус.',
      action:'Одно действие. Нужно подтвердить результат операции.',
      persistent:'Долгая задача. Нужны этапы и проверка конечного результата.',
    };
    const inputs=text ? [text] : ['Покажи список задач','Сохрани задачу «Проверить сборку» в журнале.',
      'Исследуй ошибку, исправь её и проверь тестами до готового результата'];
    const cases=inputs.map(request=>{
      const mode=initialMode(request);
      return { ...(!text && {example:request}), mode, detail:meaning[mode] };
    });
    const next='./atlas clients';
    if (!process.stdout.isTTY) return {mode:'preview',cases,next};
    console.log('Atlas · проба без запуска и сохранения\n');
    for (const item of cases) console.log((item.example ? '› '+item.example+'\n' : '')+item.detail+'\n');
    console.log('В диалоге режим может измениться по ходу работы. Посмотреть подключения — '+next);
    return;
  }
  if (positionals[0] === 'tools') {
    if (positionals.length !== 1 || Object.keys(values).some(key => key !== 'apply')) throw Error(usage);
    return tools(Boolean(values.apply));
  }
  if (values['export-preset']) {
    if (!positionals.length && Object.keys(values).length === 1)
      return validateBehavior(JSON.parse(readFileSync(join(directory, 'local.json'), 'utf8')).behavior, parseHours);
    if (positionals.length !== 1 || Object.keys(values).some(key =>
      !['export-preset', 'level', 'work-hours', 'quiet-hours'].includes(key))) throw Error(usage);
    return behaviorFor(positionals[0], values);
  }
  const dirs = [join(home, '.local/bin'), ...(process.env.PATH ?? '').split(':').filter(isAbsolute)];
  const available = [...clients, 'systemctl'].filter(name => executable(name, dirs));
  if (positionals[0]==='clients') {
    if (positionals.length!==1 || Object.keys(values).some(key=>key!=='json')) throw Error('Используйте ./atlas clients [--json]');
    const records=clientConnections(home);
    const rows=[...clients,'mcp'].map(id=>({
      id, ...(id!=='mcp' && {installed:available.includes(id),...records[id]}),
      board:'./atlas connect '+id, browser:'./atlas connect '+id+' browser',
    }));
    if (values.json || !process.stdout.isTTY) return {clients:rows};
    console.log('Atlas · программы в PATH и ~/.local/bin\n');
    for (const {id,installed,entries,pending} of rows) {
      const status = id==='mcp' ? 'Другой клиент MCP' : installed ? 'Найден' : 'Команда не найдена';
      const detail = pending ? ' · повторите последнюю команду подключения' :
        entries?.length ? ' · записи Atlas — '+entries.join(', ') : '';
      console.log('  '+id.padEnd(10)+status+detail);
    }
    const first=rows.find(row=>row.installed)??rows.at(-1);
    console.log('\nПосмотреть подключение журнала — '+first.board+'\nПодключить только браузер — '+first.browser+
      '\nПример без установки и входа — ./atlas try');
    return;
  }
  const installed = ['local.json', 'profile.md'].every(name => lstatSync(join(directory, name), { throwIfNoEntry: false })?.isFile());
  const options = { home, directory, available, projectConfig, triggerFiles };
  const inspect = (apply = false) => inspectAtlas({ ...options, apply });
  if (values.update || values.remove || values.from !== undefined) {
    const allowed = values.update ? ['update', 'from', 'apply'] : ['remove', 'apply'];
    if (positionals.length || Object.keys(values).some(key => !allowed.includes(key))) throw Error(usage);
    return maintain(options, values);
  }
  if (values.doctor || values.repair) {
    const allowed = values.doctor ? ['doctor'] : ['repair', 'apply'];
    if (positionals.length || Object.keys(values).some(key => !allowed.includes(key))) throw Error(usage);
    const report = inspect(Boolean(values.apply));
    if (report.problems.length || (report.missing.length && (values.doctor || values.apply))) process.exitCode = 1;
    return { mode: values.doctor ? 'doctor' : values.apply ? 'repair' : 'preview', ...report };
  }
  if (values.discover) {
    if (positionals.length || Object.keys(values).length !== 1) throw Error(usage);
    const hosts = Object.keys(wakeSources).filter(name => name === 'cli' || available.includes(name));
    return { available, roles: Object.keys(roles), ...discover(), installed,
      wakeSources: Object.fromEntries(hosts.map(host => [host, wakeSources[host]])) };
  }
  const preset = values.preset === undefined ? undefined : readPreset(values.preset);
  if (values.guide) {
    if (positionals.length || Object.keys(values).some(key => !['guide', 'preset'].includes(key))) throw Error(usage);
    if (lstatSync(directory, { throwIfNoEntry: false })) {
      const report = inspect();
      if (!report.ok) {
        process.exitCode = 1;
        return { mode: 'incomplete', ...report };
      }
    }
    const choices = discover();
    if (installed) {
      if (preset) throw Error('Atlas is already configured. Preset not applied. Review ' + directory);
      const reader = existsSync(join(directory, 'hub-reader.json'));
      const pendingReaders = choices.readerNames.filter(name => !existsSync(join(directory, 'hub-' + readerName(name) + '.json')));
      if (process.stdout.isTTY) {
        console.log('Atlas уже настроен · ' + JSON.stringify(directory));
        console.log('Проверка — ./atlas doctor. Дополнительные компоненты — ./atlas --help.');
        if (pendingReaders.length) console.log('Доступные профили для ./atlas --hub-reader --reader-name NAME · ' + pendingReaders.join(', '));
        if (!reader && choices.readerFiles) console.log('Для просмотра настроек чтения Hub запустите мастер с --hub-reader.');
        return;
      }
      return { mode: 'existing', directory, reader, pendingReaders, next: pendingReaders.length
        ? 'Add a named reader with --hub-reader --reader-name NAME --apply.' : !reader && choices.readerFiles
        ? 'Add the Hub client separately with --hub-reader --apply.' : 'Keep using your existing profile.' };
    }
    return guide(available, choices, (role, options) => prepare(role, options, available), preset, tools);
  }
  if (installed && !positionals.length && values['hub-reader'] &&
      Object.keys(values).every(key => ['hub-reader', 'hub-port', 'reader-name', 'apply'].includes(key))) {
    const dir = lstatSync(directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw Error('Expected a private Atlas directory.');
    const filename = 'hub-' + readerName(values['reader-name']) + '.json';
    const file = join(directory, filename);
    const data = json(readerConfig(values['hub-port'], values['reader-name']));
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && json(preparedReader(directory, values['reader-name'])) !== data) throw Error('Existing Hub settings differ. No files replaced.');
    if (values.apply && !existing) writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
    return { mode: values.apply ? 'prepared' : 'preview', directory, files: [filename], next: 'Register the reader in your MCP client.' };
  }
  if (positionals.length > 1) throw Error(usage);
  if (preset) {
    if (positionals.length && positionals[0] !== preset.role) throw Error('Conflicting Atlas roles');
    values.level ??= preset.level;
    values['work-hours'] ??= preset.workHours;
    values['quiet-hours'] ??= preset.quietHours;
    return prepare(preset.role, values, available);
  }
  return prepare(positionals[0] ?? 'assistant', values, available);
}

function triggerFiles(source, tasksProject) {
  const files = {};
  let next = 'Use the short profile in your host if desired. Run roadctl where in a project.';
  if (source === 'native' || tasksProject) {
    files['index.mjs'] = example('observe/rmj.mjs');
    files['openclaw.plugin.json'] = json({ id: 'atlas-wake', name: 'Atlas wake', activation: { onStartup: true },
      ...(tasksProject ? { contracts: { tools: ['atlas_employee'] } } : {}),
      configSchema: { type: 'object', properties: {}, additionalProperties: false } });
    next = 'After checking existing schedules, allow atlas-wake and add ' + directory + '/index.mjs to OpenClaw plugins.load.paths. Restart the host.';
  }
  if (source === 'hermes' || source === 'timer') files['rmj.mjs'] = example('observe/rmj.mjs');
  if (source === 'hermes') {
    const node = process.execPath.replaceAll("'", "'\\''");
    files['atlas-rmj.sh'] = `#!/bin/sh
exec '${node}' "$HOME/.config/road-map-journal/atlas/rmj.mjs" --hermes
`;
    next = 'Review existing triggers. Copy atlas-rmj.sh into Hermes scripts and use one cron job with --no-agent --deliver local.';
  }
  if (source === 'timer') {
    if (/["\\$%\r\n]/.test(process.execPath)) throw Error('Use a plain absolute Node path for systemd');
    files['rmj-routines.timer'] = example('scheduler/rmj-routines.timer');
    files['rmj-routines.service'] = '[Unit]\nDescription=Atlas scheduled RMJ check\n\n[Service]\nType=oneshot\nUMask=0077\n' +
      'ExecStart="' + process.execPath + '" "%h/.config/road-map-journal/atlas/rmj.mjs"\n';
    next = 'Check existing timers before linking the prepared user units. Without systemd, schedule the same Node command once a minute.';
  }
  return { files, next };
}

function tools(apply) {
  const { installTools, ...components } = roadctlPlan();
  if (apply) installTools();
  return { mode: apply ? 'prepared' : 'preview', ...components, source: 'off', next: 'roadctl where' };
}

function prepare(role, values, available) {
  if (!Object.hasOwn(roles, role) || (role !== 'employee' && values.machine !== undefined) ||
      ((values['hub-port'] !== undefined || values['reader-name'] !== undefined) && !values['hub-reader']) ||
      (values.host !== undefined && !Object.hasOwn(wakeSources, values.host))) throw Error(usage);
  const goal = values.goal ?? '';
  if (goal.length > 240 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(goal)) throw Error('The goal must fit on one line of up to 240 characters.');
  const host = values.host ?? available.find(name => Object.hasOwn(wakeSources, name)) ?? 'cli';
  const behavior = behaviorFor(role, values);
  const { level } = behavior;
  const source = level === 'authorized' ? wakeSources[host] : 'off';
  if (host !== 'cli' && !available.includes(host)) throw Error(host + ' not found. Check PATH or choose --host cli.');
  const roots = values.root ?? (source === 'off' ? [] : [process.cwd()]);
  const warnings = [];
  const config = projectConfig(roots, source, role, values.machine, values.selectedBoard, warnings);
  config.behavior = behavior;
  if (values['tasks-project'] !== undefined) {
    if (role !== 'employee' || !Object.hasOwn(config.projects, values['tasks-project']))
      throw Error('Use --tasks-project NAME with employee and the selected project root.');
    config.tasksProject = values['tasks-project'];
    if (host !== 'openclaw') config.tasksLocal = true;
  }
  const summary = level === 'manual' ? 'Respond only when asked. Do not start background work.'
    : level === 'suggest' && role !== 'assistant' ? 'Suggest the next step. Wait for approval before taking action.' : roles[role];
  const files = { 'local.json': json(config), 'profile.md': '# Atlas · ' + role + ' · v1\n\n' + summary + '\n' };
  if (goal.trim()) files['profile.md'] += '\n' + goal.trim() + '\n';
  if (values['hub-reader']) files['hub-' + readerName(values['reader-name']) + '.json'] = json(readerConfig(values['hub-port'], values['reader-name']));
  const trigger = triggerFiles(source, config.tasksProject && !config.tasksLocal);
  Object.assign(files, trigger.files);
  let next = trigger.next;
  if (config.tasksProject) next += config.tasksLocal ? ' Open ./atlas tasks locally.'
    : ' Check atlas_employee in an owner chat and verify only the owner receives plugin approvals. Fallback: /tasks or ./atlas tasks.';

  const unitDir = join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd/user');
  const existingTimers = ['rmj-routines.timer', 'roadctl-conductor.timer'].filter(name => existsSync(join(unitDir, name)));
  if (source !== 'off' && existingTimers.length)
    next = 'Existing unit files found (activity unknown). Reconcile or stop old triggers before activating Atlas. ' + next;

  const { installTools, ...components } = roadctlPlan(config.tasksProject);
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || Object.entries(files).some(([file, data]) => {
    const path = join(directory, file);
    return !lstatSync(path, { throwIfNoEntry: false })?.isFile() || readFileSync(path, 'utf8') !== data;
  }))) throw Error('Existing Atlas setup differs. Review ' + directory + ' before changing it. No files replaced.');
  if (values.apply) {
    installTools();
    if (!existing) {
      mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
      const stage = mkdtempSync(directory + '.tmp-');
      try {
        for (const [file, data] of Object.entries(files)) writeFileSync(join(stage, file), data, { flag: 'wx', mode: 0o600 });
        renameSync(stage, directory);
      } finally { rmSync(stage, { recursive: true, force: true }); }
    }
  }
  const firstTask = values['hub-reader'] ? 'Check the operations available to the selected Hub reader before using it.'
    : config.tasksProject && !config.tasksLocal ? 'Какие поручения сейчас открыты и что выполняется по расписанию?'
    : roots.length ? 'Read the selected RMJ board and suggest one next step.' : 'Describe a goal and ask for a short plan.';
  return { mode: values.apply ? 'prepared' : 'preview', role, host, source, available, existingTimers, directory,
    ...components,
    config, files: Object.keys(files), warnings, firstTask, next };
}

try { const result = await main(); if (result) console.log(json(result)); } catch (error) { console.error(error.message); process.exitCode = 1; }
