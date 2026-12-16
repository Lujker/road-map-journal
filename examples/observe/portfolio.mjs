import { road as run } from './observe.mjs';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const roadDir = join(homedir(), '.local/share/road-map-journal');
const road = await import(pathToFileURL(join(roadDir, 'roadctl.mjs')));
const { questionsFromItem } = await import(pathToFileURL(join(roadDir, 'roadctl/owner-questions-data.mjs')));
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) && id !== '.' && id !== '..';

function safe(path) {
  const stat = lstatSync(path);
  return stat.isFile() && stat.nlink === 1;
}

function configuredBoard(config, name) {
  if (!validId(name) || !Object.hasOwn(config?.projects ?? {}, name) || typeof config?.workspace !== 'string') throw Error('Invalid project');
  const dir = resolve(config.workspace, 'projects', name, 'board');
  if (realpathSync(dir) !== dir) throw Error('Invalid board');
  if (!safe(join(dir,'config.json'))) throw Error('Invalid board');
  for (const sub of ['cards','routines']) {
    const folder = join(dir,sub);
    if (!existsSync(folder)) continue;
    if (realpathSync(folder) !== folder || readdirSync(folder).some(f => f.endsWith('.md') && !safe(join(folder,f)))) throw Error('Invalid board');
  }
  const board = road.loadBoard(dir);
  if (road.boardRequires(board.config) || board.cards.some((c) => c.errors.length || !validId(c.header.id))) throw Error('Invalid board');
  return board;
}

export function workDetails(config, tool, args) {
  const { project, card, assignment } = args ?? {};
  if (!validId(project) || config.projects?.[project]?.allowWorkDetails !== true ||
      Object.keys(args).some(key => key !== 'project' && key !== tool)) throw Error('Invalid request');
  const board = configuredBoard(config, project);
  if (tool === 'assignment') {
    if (typeof assignment !== 'string' || !/^a-[a-f0-9]{32}$/.test(assignment)) throw Error('Invalid assignment');
    const file = join(board.dir, 'assignments', assignment + '.json');
    if (realpathSync(file) !== file || !safe(file)) throw Error('Invalid file');
    const item = run(board.dir, 'assignment', 'show', assignment);
    if (item.id !== assignment) throw Error('Unexpected assignment');
    const { id, state, outcome, executor, completion, cards, next, freshness, evidence_scope } = item;
    return { project, id, state, outcome, executor, completion, cards, next, freshness, evidence_scope,
      instruction: item.instructions?.at(-1) ?? item.instruction, starts: item.runs.length };
  }
  if (tool !== 'card' || !validId(card)) throw Error('Invalid card');
  if (board.cards.filter(c => c.header.id === card).length !== 1) throw Error('Expected one card');
  const { header, sections, criteria, log } = road.showJson(board, card, { log: 3 });
  const { id, title, status, as_of, blocked, depends_on, claim } = header;
  return { project, header: { id, title, status, as_of, blocked, depends_on, claim },
    goal: sections.Goal?.trim(), handoff: sections.Handoff?.trim(), criteria, log };
}

export async function portfolio(config, project) {
  const max = project === undefined ? 5 : 50;
  const limit = items => ({ total:items.length, items:items.slice(0,max), truncated:items.length>max });
  const names = project === undefined ? Object.keys(config?.projects ?? {}) : [project];
  const projects = names.slice(0, 50).map((name) => {
    const unknown = { project: name, state: 'unknown' };
    try {
      const board = configuredBoard(config, name);
      const rows = board.cards.map((c) => ({ card: c, row: road.cardRow(board, c) }));
      const compact = ({ row }) => ({ id: row.id, status: row.status, implementation: row.approved.includes('implementation'), auto: row.auto,
        depends_on: limit(row.depends_on.filter(validId)), blocked: Boolean(row.blocked) });
      const active = rows.filter(({ row }) => ['doing', 'review', 'blocked'].includes(row.status)).map(compact);
      const ready = rows.filter(({ row }) => row.status === 'ready').map(compact);
      const ideas = rows.filter(({ row }) => row.status === 'idea').map(compact);
      const queue = road.autonomyRows(board).map((q) => {
        if (!validId(q.id)) throw Error();
        const found = rows.find(({ row }) => row.id === q.id);
        return { id: q.id, status: q.status, implementation: found?.row.approved.includes('implementation') ?? false, auto: q.auto, eligible: q.eligible, next: q.next };
      });
      const decisions = rows.flatMap(({ card }) => questionsFromItem(readFileSync(card.file, 'utf8'))
        .filter((q) => ['waiting', 'decided'].includes(q.state) && validId(q.id))
        .map((q) => ({ card: card.header.id, id: q.id, state: q.state })));
      return { project: name, state: 'observed', autonomy_enabled: road.autonomyOf(board).enabled,
        active: limit(active), ready: limit(ready), queue: limit(queue), ideas: limit(ideas), decisions: limit(decisions) };
    } catch { return unknown; }
  });
  return { projects, truncated: names.length > 50 };
}
