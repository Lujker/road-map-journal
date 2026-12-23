import { execFile } from 'node:child_process';
import { realpathSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { launchEnv, valid } from './rmj.mjs';
import { mergeReviewed } from './l4-merge.mjs';

function managed(config, project) {
  if (!valid(project) || !Object.hasOwn(config.projects, project) || !valid(config.projects[project].rmjProfile))
    throw Error('Managed project required');
  const dir = join(config.workspace,'projects',project,'board');
  if (realpathSync(dir)!==dir) throw Error('Unexpected board path');
  return dir;
}

// Only the authenticated native command can supply an approval hash. The model gets read access.
export async function mandate(config, project, guard, hash) {
  const board = managed(config,project);
  const env = launchEnv(config);
  const run = async (args, options=env) => {
    guard();
    const {stdout} = await promisify(execFile)(join(homedir(),'.local/bin/roadctl'),[...args,'--board',board],
      {env:options,cwd:config.projects[project].root,timeout:15000,maxBuffer:4<<20});
    return stdout;
  };
  const read = async () => JSON.parse(await run(['mandate','show','--json']));
  let info = await read();
  if (!info.exists) return 'Для '+project+' нет мандата. Разрешения отдельных поручений остаются в силе.';
  if (hash !== undefined) {
    if (process.env.ROADCTL_RUN_ID || (process.env.ROADCTL_UNATTENDED && process.env.ROADCTL_UNATTENDED!=='0') ||
        !/^sha256-v1:[a-f0-9]{64}$/.test(hash) || info.hash!==hash || info.problems.length ||
        info.level!=='L4' || info.merge!=='main') throw Error('Invalid mandate');
    if (info.state!=='approved') {
      await run(['mandate','approve','--by','atlas-owner','--hash',hash],{HOME:homedir(),PATH:env.PATH,ROADCTL_NODE:process.execPath});
      info = await read();
      if (info.hash!==hash || !info.takes) throw Error('Approval not confirmed');
    }
  }
  guard();
  const lines = [project+' · '+info.level+' · '+info.state, info.hash,
    'Следующая карточка по мандату · '+(info.tick.next ?? 'нет'), ...info.problems];
  if (!hash) {
    const text=readFileSync(join(board,'mandate.md'),'utf8');
    if (text.length>3000 || (await read()).hash!==info.hash)
      return 'Открой полный мандат через roadctl mandate show. Подтверждение в чате недоступно.';
    lines.push(text);
  }
  return lines.join('\n');
}

// Re-evaluate the existing RMJ rule records, including dependencies, at the Git write boundary.
export function reviewedRevision(rc, config, project, id, now=Date.now()) {
  const board=rc.loadBoard(managed(config,project));
  const m=rc.readMandate(board,rc);
  const card=board.cards.find(c=>c.header.id===id);
  const h=card?.header;
  if (!m || m.state!=='approved' || m.level!=='L4' || m.merge!=='main' || m.problems.length ||
      rc.boardRequires(board.config) || board.config.autonomy?.enabled!==true || !board.config.close_reviewed ||
      rc.readPause(dirname(rc.tickLedgerPath(launchEnv(config))),now) || !card || card.errors.length ||
      h.status!=='done' || h.accepted!=='rule' || h.rule_admission!=='v1' || h.by_mandate!==m.hash ||
      !m.goals.some(g=>g.id===h.goal) || h.owner_acceptance || !/^[a-f0-9]{64}$/.test(h.rule_id) ||
      rc.ruleStale(board,card)) throw Error('No current L4 acceptance');
  const proof=JSON.parse(card.sections['Rule Evidence']);
  const {revision,basis}=rc.ruleSnapshot(board,id,config.projects[project].root);
  if ([proof.tests,proof.review].some(p=>p.result!=='pass' || p.revision!==revision || p.basis!==basis) ||
      proof.review.blockers.length || proof.worker.run===proof.review.run || proof.worker.agent===proof.review.agent)
    throw Error('Stale review');
  return revision;
}

export async function integrate(config,project,id,guard) {
  const root=config.projects[project].mainRoot;
  if (!root || realpathSync(root)!==root) throw Error('Main checkout not configured');
  const dir=join(homedir(),'.local/share/road-map-journal');
  const rc=Object.assign({},...await Promise.all(['roadctl','roadctl/mandate','roadctl/rule-acceptance','roadctl/pause']
    .map(name=>import(join(dir,name+'.mjs')))));
  const revision=reviewedRevision(rc,config,project,id);
  return mergeReviewed({root,revision,guard() {
    if (reviewedRevision(rc,config,project,id)!==revision) throw Error('Revision changed');
    guard();
  }});
}
