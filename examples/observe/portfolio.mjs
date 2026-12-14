import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const roadDir = join(homedir(), '.local/share/road-map-journal');
const road = await import(pathToFileURL(join(roadDir, 'roadctl.mjs')));
const { questionsFromItem } = await import(pathToFileURL(join(roadDir, 'roadctl/owner-questions-data.mjs')));
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) && id !== '.' && id !== '..';


export async function portfolio(config, project) {
  const max = project === undefined ? 5 : 50;
  const limit = items => ({ total:items.length, items:items.slice(0,max), truncated:items.length>max });
  const names = project === undefined ? Object.keys(config?.projects ?? {}) : [project];
  const projects = names.slice(0, 50).map((name) => {
    const unknown = { project: name, state: 'unknown' };
    if (!validId(name) || !Object.hasOwn(config?.projects ?? {}, name) || typeof config?.workspace !== 'string') return unknown;
    try {
      const dir = resolve(config.workspace, 'projects', name, 'board');
      if (realpathSync(dir) !== dir) return unknown;
      const safe = path => {
        const stat = lstatSync(path);
        return stat.isFile() && stat.nlink === 1;
      };
      if (!safe(join(dir,'config.json'))) return unknown;
      for (const sub of ['cards','routines']) {
        const folder = join(dir,sub);
        if (!existsSync(folder)) continue;
        if (realpathSync(folder) !== folder || readdirSync(folder).some(f => f.endsWith('.md') && !safe(join(folder,f)))) return unknown;
      }
      const board = road.loadBoard(dir);
      if (road.boardRequires(board.config) || board.cards.some((c) => c.errors.length || !validId(c.header.id))) return unknown;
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
