import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { sensitive, validPath } from './checkout.mjs';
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

// Resolve the roadmap separately from the source checkout. A directory is
// never created by a preview, a model call or a read-only status request.
function directory(path) {
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (!stat) return false;
  if (!stat.isDirectory() || stat.uid!==process.getuid() || realpathSync(path)!==path) throw Error('Invalid board path');
  return true;
}
function regular(path,limit=1024*1024) {
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (!stat) return;
  if (!stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid() || stat.size>limit || realpathSync(path)!==path)
    throw Error('Invalid roadmap file');
  return new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(path));
}
export function awayBoard(config,project) {
  try {
    const {workspace}=config;
    if (!isAbsolute(workspace) || !directory(workspace) || !/^[a-z0-9][\w.-]{0,62}$/i.test(project) ||
        !Object.hasOwn(config.projects,project) || project==='agent-workspace') return;
    const root=realpathSync(config.projects[project].root);
    const dir=join(workspace,'projects',project,'board');
    if (root===dir || root.startsWith(dir+'/') || dir.startsWith(root+'/')) return;
    for (const p of [join(workspace,'projects'),dirname(dir),dir]) if (!directory(p)) return 'new';
    if (!directory(join(dir,'cards'))) return;
    const raw=regular(join(dir,'config.json'),65536), settings=JSON.parse(raw);
    // Managed or custom roadmaps have their own admission path.
    if (settings.board_version!==1 || settings.personal_inbox || settings.roadmap_link?.rule || settings.course || settings.mandate ||
        Object.keys(settings.status_map??{}).length || settings.autonomy?.enabled===true ||
        ['course.json','mandate.json','plan.json'].some(file=>lstatSync(join(dir,file),{throwIfNoEntry:false}))) return;
    return hash(dir,raw);
  } catch { return; }
}

export const boardCard=id=>'AW.'+id.replaceAll('-','').slice(0,16);
const changed=()=>{throw Error('Roadmap changed');};
const roadDir=(config,run)=>join(config.workspace,'projects',run.project,'board');
const sameBoard=(a,b)=>a?.replace(/\r\n/g,'\n').split('\n').slice(1).join('\n').trimEnd()===
  b?.replace(/\r\n/g,'\n').split('\n').slice(1).join('\n').trimEnd();

function ensureBoard(db,config,run,guard,api) {
  const dir=roadDir(config,run), project=dirname(dir);
  const target=awayBoard(config,run.project);
  if (!target || target!==run.board && run.board!=='new') changed();
  if (run.board==='new') {
    // Opt in once for this exact path. Do not touch the checkout, enable a
    // conductor, publish the board or create credentials for unattended use.
    const raw=JSON.stringify({board_version:1,title:run.project,language:'ru',close_reviewed:false},null,2)+'\n';
    guard();
    if (target==='new') {
      for (const p of [join(config.workspace,'projects'),project]) if (!directory(p)) mkdirSync(p,{mode:0o700});
      if (awayBoard(config,run.project)!=='new') changed();
      const stage=mkdtempSync(join(project,'.atlas-road-'));
      try {
        mkdirSync(join(stage,'cards'),{mode:0o700});
        writeFileSync(join(stage,'config.json'),raw,{mode:0o600,flag:'wx'});
        writeFileSync(join(stage,'BOARD.md'),api.generateBoard(api.loadBoard(stage)),{mode:0o600,flag:'wx'});
        guard();
        if (lstatSync(dir,{throwIfNoEntry:false})) changed();
        renameSync(stage,dir);
      } finally {
        if (lstatSync(stage,{throwIfNoEntry:false})) {
          for (const name of ['config.json','BOARD.md']) if (lstatSync(join(stage,name),{throwIfNoEntry:false})) unlinkSync(join(stage,name));
          rmdirSync(join(stage,'cards'));
          rmdirSync(stage);
        }
      }
    }
    const created=hash(dir,raw);
    if (awayBoard(config,run.project)!==created) changed();
    if (!db.prepare("UPDATE away_runs SET board=? WHERE id=? AND owner=? AND board='new'").run(created,run.id,run.owner).changes) changed();
    run.board=created;
  }
  return dir;
}

function replaceKnown(file,before,after,guard) {
  if (before===after) return;
  const temp=join(dirname(file),'.atlas-'+randomUUID());
  writeFileSync(temp,after,{flag:'wx',mode:0o600});
  try {
    guard();
    if (regular(file)!==before) changed();
    if (before===undefined) linkSync(temp,file);
    else renameSync(temp,file);
  } finally { if (lstatSync(temp,{throwIfNoEntry:false})) unlinkSync(temp); }
}

const dateOf=at=>new Date(at).toISOString().slice(0,10);
function roadmapText(run,item,status) {
  const {source,test,revision}=item;
  const selected=dateOf(item.created), date=item.finished?dateOf(item.finished):selected;
  const id=boardCard(item.id);
  if (!validPath(source) || !validPath(test) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision) ||
      !/^AW\.[0-9a-f]{16}$/.test(id)) changed();
  const outcome=item.outcome;
  const review=outcome==='REVIEW';
  const verified=review || ['PASS','NO_CHANGE'].includes(outcome) && item.verified;
  const facts={REVIEW:'Изменение прошло проверку и независимое ревью. Ожидается решение владельца.',
    NO_CHANGE:!verified?'Изменения не подтверждены.':item.notReproduced?
      'При повторной проверке исходный сбой не воспроизвёлся.':'Исходные тесты прошли. Подтверждённой правки нет.',
    PASS:'Исходные тесты прошли в изоляции. Новая правка не предложена.',
    SKIP:'Проверяемая гипотеза не подтверждена.',STOP:'Серия остановлена владельцем или доступ отозван.',
    BLOCKED:'Нет подтверждённого результата. Нужна сверка перед повтором.'};
  const reason=item.skipped && verified && !review ? 'Проверка с пропусками. Правок нет.' :
    outcome ? facts[outcome]??facts.BLOCKED : '';
  const evidence=[reason,item.tests,item.ref && /^[a-f0-9]{10}$/.test(item.ref) && 'Запуск '+item.ref+'.'].filter(Boolean).join(' ');
  const subject=source.split('/').pop().slice(0,60);
  const pending=status==='ready';
  const title=(item.suite?'Проверка набора':item.failed?'Сбой проверки':'Граничные условия')+' · '+subject;
  return ['---','id: '+id,'title: '+title,'status: '+status,'owner_acceptance: required',
    ...(!pending && item.started ? ['approved: owner, '+dateOf(run.started)+', scope=implementation, source=Atlas DM '+run.id+' local only'] : []),
    'as_of: '+date,'---','','## Goal','',
    'Проверить '+source+' на версии '+revision+'. '+(item.suite?'Запустить набор в изоляции без правок.':item.failed?'Установить причину повторной ошибки тестов.':'Найти непроверенное требование и проверить на конкретном входе.'),
    '','## Plan','',...(item.suite?[
      '1. Сверить версию, доступ и доступность набора.',
      '2. Запустить существующие тесты без сети и модели. Записать число пройденных тестов либо причину остановки.'
    ]:[
      '1. Сопоставить поведение с '+test+'.',
      '2. Воспроизвести расхождение или проверить пробел покрытия. Подготовить только обоснованную локальную правку.',
      '3. Проверить результат на исходном наборе. Для изменения получить независимое ревью.'
    ]),
    '','## Acceptance','',
    '- ['+(verified?'x':' ')+'] a1: '+(item.suite?'На указанной версии пройден хотя бы один тест, нет сбоев.':
      'Проверка выполнена на указанной версии, для правки есть подтверждение ревью.'),
    '','## Evidence','',...(evidence?['- '+(verified?'a1: ':'')+evidence]:[]),
    '','## Log','','- '+selected+' [Atlas] Задача отобрана в режиме «Поработай без меня».',
    ...(item.started?['- '+dateOf(item.started)+' [Atlas] Начата локальная проверка.']:[]),
    ...(reason?['- '+date+' [Atlas] '+reason]:[]),
    '','## Handoff','',review?'Сверить предложение · /atlas status '+item.ref+'. Решение за владельцем.':
      reason || (pending?'Ждёт очереди.':'Дождаться проверенного результата.'),''].join('\n');
}

// Compare the recorded card and index before replacing either. Save the
// expected digests before touching disk so a crash after either rename is
// distinguishable from a manual edit. A finished card is never rewritten.
export async function syncRoad(db,config,run,items,guard,api) {
  if (!items.length) return;
  api??=await import(join(homedir(),'.local/share/road-map-journal/roadctl.mjs'));
  guard();
  const dir=ensureBoard(db,config,run,guard,api);
  const result=api.withRepoLock({dir,project:dirname(dir)},()=>{
    const check=()=>{
      guard();
      if (awayBoard(config,run.project)!==run.board) changed();
    };
    check();
    const cards=join(dir,'cards'), index=join(dir,'BOARD.md');
    for (const sub of [cards,join(dir,'routines')]) if (directory(sub))
      for (const file of readdirSync(sub)) if (file.endsWith('.md')) regular(join(sub,file));
    const board=api.loadBoard(dir);
    if (api.boardRequires(board.config) || board.cards.some(c=>c.errors.length)) changed();
    const limit=board.config.limits?.board_bytes??6144;
    let summary=regular(index);
    if (summary!==undefined && !/^<!-- Generated by roadctl [^\r\n]+ -->\r?\n# /.test(summary)) changed();
    for (const item of items) {
      const file=join(cards,boardCard(item.id)+'-atlas.md');
      const old=regular(file);
      const prev=JSON.parse(item.road);
      const prior=board.cards.find(c=>c.header.id===boardCard(item.id));
      if (prior && prior.file!==file || old===undefined && prev.hash ||
          old!==undefined && ![prev.hash,prev.next].includes(hash(old))) changed();
      if (summary!==undefined && !sameBoard(summary,api.generateBoard(board)) &&
          !(prev.index===hash(summary) && old!==undefined && prev.next===hash(old))) changed();
      const expected={...item,created:prev.created,started:prev.started??item.started};
      let status=item.outcome ? item.outcome==='REVIEW'?'review':'parked' : expected.started?'doing':'ready';
      // Leave space for the next active card. Park older overflow in the
      // native list; all evidence and the review in Atlas remain available.
      const previous=board.cards.indexOf(prior);
      // A repeated no-op needs only the already verified file and scope.
      if (prev.hash && !prev.next && !item.outcome &&
        (prev.started || !item.started) && prev.hash===hash(roadmapText(run,expected,status))) continue;
      if (status==='review' && Buffer.byteLength(api.generateBoard({...board,cards:board.cards.filter(c=>c!==prior)}))+640>limit) {
        status='parked';
      }
      const text=roadmapText(run,expected,status);
      const next=hash(text);
      const save=(value,from)=>{
        const passed=value==='closed' && item.verified && Number.isSafeInteger(item.passed) && item.passed>0 ? item.passed : null;
        if (!db.prepare('UPDATE local_work SET road=?,passed=?,skipped=? WHERE owner=? AND away=? AND id=? AND road=?')
          .run(value,passed,value==='closed'?item.skipped??null:null,run.owner,run.id,item.id,from).changes) changed();
        return value;
      };
      const scratch=join(dir,'.atlas-'+randomUUID());
      writeFileSync(scratch,text,{flag:'wx',mode:0o600});
      let fresh;
      try { fresh=api.parseCard(scratch); } finally { unlinkSync(scratch); }
      if (fresh.errors.length || fresh.header.id!==boardCard(item.id)) changed();
      fresh.name=boardCard(item.id)+'-atlas.md';
      fresh.file=file;
      if (previous<0) board.cards.push(fresh);
      else board.cards[previous]=fresh;
      board.cards.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
      const generated=api.generateBoard(board);
      if (Buffer.byteLength(generated)>limit) changed();
      check();
      const stamp={created:expected.created,failed:item.failed,held:prev.held,started:expected.started,passed:prev.passed,issue:prev.issue};
      const writing=save(JSON.stringify({...stamp,hash:old===undefined?undefined:hash(old),next,index:hash(summary)}),item.road);
      replaceKnown(file,old,text,check);
      if (regular(file)!==text) changed();
      replaceKnown(index,summary,generated,check);
      if (regular(file)!==text || regular(index)!==generated) changed();
      summary=generated;
      save(item.outcome?'closed':JSON.stringify({...stamp,hash:next}),writing);
    }
    return true;
  },100);
  if (result!==true) changed();
}

export function roadCurrent(db,config,run,id,requireStart=true) {
  const {road}=db.prepare('SELECT road FROM local_work WHERE owner=? AND away=? AND id=?').get(run.owner,run.id,id)??{};
  if (!road || road==='closed' || awayBoard(config,run.project)!==run.board) return false;
  const stamp=JSON.parse(road);
  return (!requireStart || !!stamp.started) && !stamp.next && stamp.hash===hash(regular(join(roadDir(config,run),'cards',boardCard(id)+'-atlas.md')));
}
