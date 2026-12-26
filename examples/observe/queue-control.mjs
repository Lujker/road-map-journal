import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { openJobs } from './jobs.mjs';
import { launchEnv, startAssignment, valid } from './rmj.mjs';

const cli = () => join(homedir(), '.local/bin/roadctl');
const exec = promisify(execFile);

async function snapshot(config, project) {
  if (!valid(project) || !Object.hasOwn(config.projects, project)) throw Error('Unknown project');
  const { root, rmjProfile } = config.projects[project];
  const board = join(config.workspace, 'projects', project, 'board');
  if (realpathSync(board) !== board || realpathSync(root) !== root) throw Error('Invalid RMJ paths');
  const options = { cwd: root, env: launchEnv(config), timeout: 15000, maxBuffer: 8 << 20 };
  const read = async (...args) => JSON.parse((await exec(cli(), [...args, '--json', '--board', board], options)).stdout);
  const items = await read('assignment', 'list');
  const { paused } = await read('pause', 'status');
  if (typeof paused !== 'boolean') throw Error('Unknown pause state');
  // Preselection only. The supervisor checks approval, dependencies and claims again under lock.
  const candidates = items.filter(item => {
    if (!valid(rmjProfile) || item.state !== 'accepted' || item.cards.length !== 1 || item.runs.length ||
        !/^a-[0-9a-f]{32}$/.test(item.id) || item.accepted?.as !== item.executor) return false;
    const [card] = item.cards_current;
    const scope = /\bscope=([^\s,]+)/.exec(card?.approval)?.[1].split('+') ?? [];
    const mandate = card?.l4_admitted === true && /^sha256-v1:[a-f0-9]{64}$/.test(card.recorded_mandate)
      && card.recorded_mandate === card.approval;
    return card?.id === item.cards[0] && ['ready', 'doing'].includes(card.status) &&
      (mandate || (scope.includes('implementation') && scope.includes('auto'))) && !card.claim && card.delegation?.state === 'open';
  });
  return { paused, items, candidates };
}

function matchesCard(item,card) {
  return item.cards[0]===card.id && item.executor===card.agent &&
    /\bscope=([^\s,]+)/.exec(item.cards_current[0]?.approval)?.[1].split('+').includes('auto');
}

export async function eligibleIds(config, project, card) {
  const { paused, candidates } = await snapshot(config, project);
  return paused ? [] : candidates.filter(item=>!card || matchesCard(item,card)).map(item => item.id);
}

export async function queueControl(config, action, project, guard, { assignmentId, card } = {}) {
  guard();
  if (action === 'pause' || action === 'resume') {
    // Native, authenticated owner command only. Never remove a caller's unattended markers.
    if (project !== undefined || assignmentId !== undefined || process.env.ROADCTL_RUN_ID ||
        (process.env.ROADCTL_UNATTENDED && process.env.ROADCTL_UNATTENDED !== '0')) throw Error('Owner only');
    const args = action === 'pause' ? ['pause', '--by', 'atlas-owner'] : ['resume'];
    // Match managed launches' HOME and state directory even if the gateway has custom XDG settings.
    const options = { timeout: 15000, env: { HOME: homedir(), ROADCTL_NODE: process.execPath, PATH: launchEnv(config).PATH } };
    const paused = async () => JSON.parse((await exec(cli(), ['pause', 'status', '--json'], options)).stdout).paused;
    if (action === 'pause' && await paused() === true) return 'RMJ на этой машине уже приостановлен.';
    guard();
    await exec(cli(), args, options);
    if (await paused() !== (action === 'pause')) throw Error('Could not confirm RMJ pause state');
    return action === 'pause'
      ? 'Новые запуски RMJ на этой машине приостановлены для всех проектов. Текущие процессы продолжаются.'
      : 'Пауза RMJ на этой машине снята для всех проектов. Условия запуска сохранены.';
  }
  if (!['overview', 'next'].includes(action)) throw Error('Unknown queue action');
  const { paused, candidates, items } = await snapshot(config, project);
  guard();
  if (action === 'overview') {
    return [project + ' · RMJ · ' + (paused ? 'пауза на машине' : 'без паузы'),
      'Поручений ' + items.length + ' · кандидатов на запуск ' + candidates.length,
      ...candidates.slice(0, 10).map(item => item.cards[0] + ' · ' + item.id)].join('\n');
  }
  if (paused) return 'RMJ на паузе. Запуска не было.';
  const selected = assignmentId === undefined ? candidates : candidates.filter(item => item.id === assignmentId && (!card || matchesCard(item,card)));
  if (!selected.length) return 'Нет подходящего принятого поручения RMJ с разрешением на автозапуск или действующим L4. Запуска не было.';
  if (selected.length > 1) return 'Несколько поручений RMJ. Уточни назначение. Запуска не было.';
  const wait = selected[0].cards_current[0].l4_wait_ms;
  if (wait>0) return assignmentId ? {wait} : 'Адаптивный перерыв RMJ. Осталось минут: '+Math.ceil(wait/60000);
  const db = openJobs();
  try { return await startAssignment(db, config, project, selected[0].id, guard); }
  finally { db.close(); }
}
