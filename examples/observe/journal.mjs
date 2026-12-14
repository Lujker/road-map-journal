import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { sensitive } from './checkout.mjs';
import { isAbsolute, join, resolve, dirname, relative } from 'node:path';

const run = (file, args, cwd) => execFileSync(file, args, { cwd, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const git = (cwd, ...args) => run('git', args, cwd);
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function context(config, project, card, text) {
  if (typeof project !== 'string' || !config || !Object.hasOwn(config.projects ?? {}, project) || !/^[\w.-]+$/.test(project) || project === '.' || project === '..' ||
      !isAbsolute(config.workspace ?? '') || !isAbsolute(config.projects[project]?.root ?? '') ||
      typeof card !== 'string' || !/^[\w.-]+$/.test(card) || typeof text !== 'string' ||
      !text.trim() || sensitive.test(text) || /\p{Cf}/u.test(text) || text.length > 400 || /[\x00-\x1f\x7f`<>]/.test(text) || text !== text.replace(/\s+/g, ' ').trim()) throw Error('Invalid request');
  const board = resolve(config.workspace, 'projects', project, 'board');
  if (realpathSync(board) !== board || realpathSync(join(board, 'cards')) !== join(board, 'cards')) throw Error('Invalid board');
  const files = readdirSync(join(board, 'cards')).filter(f => f.endsWith('.md'));
  const matches = files.flatMap(f => {
    const file = join(board, 'cards', f);
    if (realpathSync(file) !== file) throw Error('Invalid card');
    const content = readFileSync(file, 'utf8');
    const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
    return header?.split(/\r?\n/).some(line => line === `id: ${card}`) ? [{ file, content }] : [];
  });
  if (matches.length !== 1) throw Error('Card not found');
  return { board, ...matches[0] };
}
function version(project, card, text, content) { return hash(project, card, text, content); }
function duplicate(content, text) {
  const log = content.replace(/\r\n/g, '\n').match(/^## Log\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? '';
  return log.split('\n').some(line => /^- \d{4}-\d{2}-\d{2} \[[^\]]+\] /.test(line) && line.replace(/^- \d{4}-\d{2}-\d{2} \[[^\]]+\] /, '') === text);
}
function clean(board) {
  return !git(dirname(board), 'status', '--porcelain', '--untracked-files=all', '--', '.');
}

export async function previewLog(config, project, card, text) {
  try {
    const c = context(config, project, card, text);
    return { project, card, text, version: version(project, card, text, c.content) };
  } catch { throw Error('Cannot preview journal entry'); }
}

export async function recordLog(config, proposal) {
  let wrote = false;
  try {
    const { project, card, text, version: expected } = proposal ?? {};
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw Error();
    const api = await import(join(homedir(), '.local/share/road-map-journal/roadctl.mjs'));
    const { board } = context(config, project, card, text);
    if (git(board, 'rev-parse', '--show-toplevel') !== config.workspace) throw Error();
    const result = api.withRepoLock(api.loadBoard(board), () => {
      const conflict = { state:'conflict' };
      if (!clean(board) || !git(board,'rev-parse','--abbrev-ref','--symbolic-full-name','@{u}').startsWith('origin/') ||
          git(board, 'rev-list', '--count', '@{u}..HEAD') !== '0') return conflict;
      const pull = api.pullBoard(api.loadBoard(board));
      if (!['pulled', 'up-to-date'].includes(pull.status) || !clean(board)) return conflict;
      const c = context(config, project, card, text);
      if (duplicate(c.content, text)) return { state: 'duplicate' };
      if (version(project, card, text, c.content) !== expected || api.sanitizeText(text, 400) !== text) return conflict;
      wrote = true;
      api.appendLog(api.loadBoard(board), card, text, { author:'Atlas' });
      const local = { state: 'local' };
      if (!duplicate(readFileSync(c.file,'utf8'), text)) return local;
      const save = api.saveBoard(api.loadBoard(board), 'Atlas log ' + project + ' ' + card);
      if (save.status !== 'pushed') return local;
      git(board, 'fetch', '--quiet', 'origin');
      const upstream = git(board, 'show', '@{u}:' + relative(config.workspace, c.file));
      return duplicate(upstream, text) ? { state:'saved' } : local;
    });
    return result.state ? result : { state:'conflict' };
  } catch { return { state: wrote ? 'local' : 'conflict' }; }
}
