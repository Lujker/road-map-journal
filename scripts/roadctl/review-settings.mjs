import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readConductor } from './launch.mjs';
import { boardEvents } from './digest.mjs';
import { nowMs } from './run-store.mjs';
import { acquireLock, stateDir } from './state.mjs';

const defaults = { enabled: false, profile: null, model: null, host: null, every: '1d', urgent: [], periodic: false };
// Only the explicitly paired service clone shares settings and results with its owner clone.
export function reviewBoardIdentity(boardDir, env) {
  const dir = fs.realpathSync(boardDir);
  const projects = path.dirname(path.dirname(dir));
  if (path.basename(projects) !== 'projects' || path.basename(dir) !== 'board') return dir;
  const service = readConductor(env).conductor?.service;
  if (!service?.owner_clone || !fs.existsSync(service.workspace) || !fs.existsSync(service.owner_clone)) return dir;
  if (path.dirname(projects) !== fs.realpathSync(service.workspace)) return dir;
  return path.join(fs.realpathSync(service.owner_clone), 'projects', path.basename(path.dirname(dir)), 'board');
}
export function savedReviewPath(dir, env) {
  const identity = reviewBoardIdentity(dir, env);
  return path.join(stateDir(env), 'project-reviews', crypto.createHash('sha256').update(identity).digest('hex') + '.json');
}
export function readReviewSource(source) {
  const info = fs.statSync(source);
  if (!info.isFile() || info.size > 1048576) throw new Error('review source needs a regular file of at most 1 MiB');
  const data = fs.readFileSync(source, 'utf8');
  return { data, hash: 'sha256-v1:' + crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex') };
}
function connectionFiles(dir, env) {
  const file = savedReviewPath(dir, env);
  if (!fs.existsSync(file)) return {};
  const sources = JSON.parse(fs.readFileSync(file, 'utf8')).sources.files ?? {};
  return Object.fromEntries(Object.entries(sources).map(([kind, source]) => [kind, { path: source.path, hash: readReviewSource(source.path).hash }]));
}
function location(board, env) {
  const dir = reviewBoardIdentity(board.dir, env);
  const projects = path.dirname(path.dirname(dir));
  const workspace = path.basename(projects) === 'projects' ? projects : env.ROADCTL_WORKSPACE || projects;
  const tag = crypto.createHash('sha256').update(path.resolve(workspace)).digest('hex');
  return { dir, file: path.join(stateDir(env), 'project-reviews', tag + '.settings.json') };
}
function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { common: {}, boards: {} }; throw error; }
}
function effective(data, dir) {
  return { ...defaults, connected_at: null, connected_files: data.fileBaselines?.[dir] ?? {}, connected_cursor: data.baselines?.[dir] ?? null, ...data.common, ...data.boards[dir], sources: ['board', 'plan', 'journal'], inherited: !Object.hasOwn(data.boards[dir] ?? {}, 'enabled') };
}
export function reviewSettings(board, env) {
  const { dir, file } = location(board, env);
  return effective(read(file), dir);
}
export function setReviewSettings(board, env, { all = false, ...options }, boards = [board]) {
  const patch = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(defaults, key)) throw new Error('unknown review setting: ' + key);
    if (['periodic', 'enabled'].includes(key) && typeof value !== 'boolean') throw new Error(key + ' must be boolean');
    if (['profile', 'model', 'host'].includes(key) && !(typeof value === 'string' && /^[a-z0-9][a-z0-9@._:/-]{0,127}$/i.test(value))) throw new Error('invalid review ' + key);
    if (key === 'urgent' && !(Array.isArray(value) && value.every(item => typeof item === 'string' && /^[a-z0-9._:-]{1,128}$/i.test(item)))) throw new Error('invalid urgent review keys');
    if (key === 'every') {
      const match = /^(\d+)(m|h|d)$/.exec(value);
      const minutes = match && Number(match[1]) * { m: 1, h: 60, d: 1440 }[match[2]];
      if (minutes < 5 || minutes > 43200) throw new Error('review interval must be between 5m and 30d');
    }
  }
  const { dir, file } = location(board, env);
  const lock = acquireLock(file + '.lock', { strict: true, staleMs: 30000, waitMs: 5000 });
  if (!lock.ok) throw new Error('review settings lock: ' + lock.reason);
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    const data = read(file);
    const prior = all ? data.common : effective(data, dir);
    if (patch.enabled === true) {
      const cursor = (target, identity) => {
        const seen = boardEvents(target, env).map((event) => event.sig);
        return 'events-v1:' + Buffer.from(JSON.stringify({ board: identity, consumer: 'review', seen })).toString('base64url');
      };
      if (all && !prior.enabled) {
        data.baselines = {};
        data.fileBaselines = {};
        for (const target of boards) {
          const other = location(target, env);
          if (other.file === file) {
            data.baselines[other.dir] = cursor(target, other.dir);
            data.fileBaselines[other.dir] = connectionFiles(target.dir, env);
          }
        }
      } else if (!all) {
        patch.connected_cursor = prior.enabled && prior.connected_cursor || cursor(board, dir);
        patch.connected_files = prior.enabled ? prior.connected_files : connectionFiles(board.dir, env);
      }
      patch.connected_at = prior.enabled && prior.connected_at ? prior.connected_at : new Date(nowMs(env)).toISOString();
    }
    if (all) Object.assign(data.common, patch);
    else data.boards[dir] = { ...data.boards[dir], ...patch };
    fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return effective(data, dir);
  } finally { fs.rmSync(tmp, { force: true }); lock.release(); }
}
