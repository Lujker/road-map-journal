import { randomUUID } from 'node:crypto';
import { freemem } from 'node:os';
import { localState, resumeLocal, pauseLocal, acknowledgeLocal, recordReport } from './local-lease.mjs';
import { launch, preflight } from './jobs.mjs';
import { validTest } from './checks.mjs';
import { sensitive, validPath, gitFor, readBase } from './checkout.mjs';
import { unit } from './units.mjs';

export function localSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_work(
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, args TEXT NOT NULL,
    phase TEXT DEFAULT 'ready', job TEXT UNIQUE, next INTEGER DEFAULT 0, tries INTEGER DEFAULT 0,
    reason TEXT DEFAULT '', delivery TEXT, UNIQUE(owner,scope,args));
    CREATE TABLE IF NOT EXISTS local_stop_notice(owner TEXT,generation INTEGER,PRIMARY KEY(owner,generation));
    CREATE TRIGGER IF NOT EXISTS local_suppress AFTER INSERT ON events
      WHEN EXISTS(SELECT 1 FROM local_work WHERE job=new.job_id)
      BEGIN UPDATE events SET announced=1 WHERE id=new.id; END;`);
}

const scope = (config,p) => JSON.stringify([config.workspace,config.projects[p]]);
// Fixed scope from the owner, not instructions from repository text.
// A single goal selects at most three source/test pairs from one snapshot.
function planGoal(db,config,owner,{project,task,files}) {
  const settings=config.projects[project];
  if (!task?.trim() || task.length>600 || sensitive.test(task) || !settings ||
      !config.reviewedProjects.has(project) || 'rmjProfile' in settings) throw Error();
  const base=readBase(settings.root,[]);
  if (base.branch!==settings.trustedBranch) throw Error('Branch changed');
  const git=gitFor(settings.root);
  const paths=new Set(git('ls-tree','-rz',base.revision).toString().split('\0')
    .filter(r=>/^100(?:644|755) blob /.test(r)).map(r=>r.split('\t')[1]).filter(validPath));
  const recent=new Set(git('diff-tree','--root','--no-commit-id','--name-only','-r','-z',base.revision).toString().split('\0'));
  const selected=[];
  for (const test of paths) {
    if (!validTest(test)) continue;
    const source=test.replace(/\.test\.(mjs|js|cjs)$/,'.$1').replace(/(^|\/)test_([^/]+)\.py$/,'$1$2.py').replace(/_test\.py$/,'.py');
    if (!paths.has(source) || source===test || validTest(source) || (files?.length && !files.includes(source))) continue;
    selected.push({source,test,score:Number(recent.has(source)||recent.has(test))});
  }
  selected.sort((a,b)=>b.score-a.score);
  const items=[];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const {source,test} of selected.slice(0,3)) {
      const spec={project,task:task.trim()+' · '+source+
        '. Найди и исправь только конкретный дефект в рамках цели. Не меняй интерфейс, права или правила доступа. Если доказательств нет — верни пустой edits. Кратко опиши вывод.',
        files:[source],tests:[test],mode:'develop',agent:'auto',snapshot:base.revision};
      if (db.prepare('INSERT OR IGNORE INTO local_work(id,owner,scope,args) VALUES(?,?,?,?)')
          .run(randomUUID(),owner,scope(config,project),JSON.stringify(spec)).changes) items.push(source);
    }
    db.exec('COMMIT');
  } catch(e) { db.exec('ROLLBACK'); throw e; }
  return {localOnly:true,items,reason:items.length?null:selected.length?'already_planned':'no_matching_tests'};
}

export function localControl(db,config,owner,args) {
  localSchema(db);
  const s=localState(db,owner);
  if (args.action==='localStatus') return {...s,
    notice:['reports','expired'].includes(s.reason) ? stopText(s) : undefined,items:db.prepare(
    'SELECT w.phase,w.reason,w.delivery,j.ref,j.state FROM local_work w LEFT JOIN jobs j ON w.job=j.id WHERE w.owner=? ORDER BY w.rowid DESC LIMIT 20').all(owner)};
  if (args.action==='localPause') return pauseLocal(db,owner);
  if (!config.fullAccess || !config.directLaunch || db.prepare('SELECT 1 FROM atlas_stop').get()) throw Error();
  if (args.action==='localResume') {
    if (s.state==='active') return s;
    db.prepare("UPDATE local_work SET delivery='uncertain' WHERE owner=? AND delivery='sending' AND next<=?").run(owner,Date.now());
    return resumeLocal(db,owner);
  }
  if (args.action==='localAck') return acknowledgeLocal(db,owner);
  if (args.action==='localGoal' && s.state==='active') return planGoal(db,config,owner,args);
  const {project,task,files,tests,create,context}=args;
  const settings=config.projects[project];
  if (args.action!=='localPlan' || s.state!=='active' || !settings || !config.reviewedProjects.has(project) ||
      'rmjProfile' in settings || !task?.trim() || sensitive.test(task) || !files?.length || !tests?.length) throw Error();
  const spec={project,task,files,tests,create,context,mode:'develop',agent:'auto'};
  const changes=db.prepare(`INSERT OR IGNORE INTO local_work(id,owner,scope,args) VALUES(?,?,?,?)`)
    .run(randomUUID(),owner,scope(config,project),JSON.stringify(spec)).changes;
  return {queued:!!changes,localOnly:true};
}

export function stopText(s) {
  return ['🛑🔴 АВТОНОМНАЯ РАЗРАБОТКА ОСТАНОВЛЕНА',
    s.reason==='reports'?'10 отчётов без ответа.':'7 суток без подтверждения владельца.',
    'Локальные результаты сохранены. Для продолжения напиши «Возобнови автономную работу».'].join('\n');
}

function summary(row) {
  const {project,task,files,snapshot}=JSON.parse(row.args);
  const edit=row.edit && JSON.parse(row.edit);
  const ready=row.state==='review' && edit?.verdict && edit.tree && !edit.reviewErrors?.length;
  const label=ready?'✅ Проверено локально':row.state==='completed'?'ℹ️ Без изменений':'⚠️ Нужна сверка';
  const detail=String(row.result||'').replace(/\s+/g,' ').slice(0,200);
  return [label+' · '+project+' · '+(snapshot?files[0]:task.replace(/\s+/g,' ').slice(0,100)),
    detail && !sensitive.test(row.result) ? detail : row.reason,
    !ready && row.state!=='completed' && 'Рекомендую отложить этот пункт и продолжить независимые задачи. Как поступить?'
  ].filter(Boolean).join('\n');
}

export async function localTick(db,config,owner,guard,deliver,options={}) {
  localSchema(db);
  const state=()=>localState(db,owner);
  let s=state();
  if (s.state==='off') return;
  const check=project=>{
    guard(project);
    if (state().state!=='active' || !config.fullAccess) throw Error();
  };
  const stop=async()=>{
    db.prepare("UPDATE jobs SET state='stopped' WHERE state='queued' AND id IN (SELECT job FROM local_work WHERE owner=?)").run(owner);
    for (const {id} of db.prepare(`SELECT j.id FROM local_work w JOIN jobs j ON j.id=w.job
        WHERE w.owner=? AND j.state IN ('starting','running')`).all(owner))
      await (options.manage??unit)('stop',id);
    if (deliver && ['reports','expired'].includes(s.reason) && state().state==='paused' &&
        db.prepare('INSERT OR IGNORE INTO local_stop_notice VALUES(?,?)').run(owner,s.generation).changes)
      await deliver(stopText(s));
  };
  if (s.state==='paused') return stop();
  if (!config.fullAccess) { s=pauseLocal(db,owner); return stop(); }
  // Existing work is reconciled, never dispatched twice after a lost response.
  db.prepare("UPDATE local_work SET phase='done',reason='Обрыв до регистрации запуска. Требуется сверка.' WHERE owner=? AND phase='claim' AND next<=?").run(owner,Date.now());
  db.prepare(`UPDATE local_work SET phase='done' WHERE owner=? AND phase='bound'
    AND job IN (SELECT id FROM jobs WHERE state NOT IN ('draft','starting','running','queued','revising','applying'))`).run(owner);
  const sending=db.prepare("SELECT next FROM local_work WHERE owner=? AND delivery='sending'").get(owner);
  if (sending) {
    if (sending.next<=Date.now()) {
      db.prepare("UPDATE local_work SET delivery='uncertain' WHERE owner=? AND delivery='sending'").run(owner);
      pauseLocal(db,owner);
    }
    return;
  }
  const rows=db.prepare(`SELECT w.*,j.state,j.result,j.edit FROM local_work w LEFT JOIN jobs j ON w.job=j.id
    WHERE w.owner=? AND phase='done' AND delivery IS NULL ORDER BY w.rowid LIMIT 4`).all(owner);
  const canStart=s.expires-Date.now()>1800000 && options.allowWork!==false &&
    (options.memory??freemem())>=1024**3 &&
    !db.prepare("SELECT 1 FROM jobs WHERE state IN ('starting','running','queued','applying','revising')").get();
  const ready=db.prepare("SELECT 1 FROM local_work WHERE owner=? AND phase='ready' AND next<=?").get(owner,Date.now());
  const canGroup=canStart && rows.length<4 && ready &&
    rows.every(row=>JSON.parse(row.args).snapshot && ['review','completed'].includes(row.state));
  if (rows.length && !canGroup && deliver) {
    const id=randomUUID();
    check(JSON.parse(rows[0].args).project);
    const message=['🌙 Атлас · локальный отчёт',...rows.map(summary),'Без слияния и публикации.'].join('\n\n');
    const changed=db.prepare("UPDATE local_work SET delivery='sending',next=? WHERE owner=? AND delivery IS NULL AND id IN (SELECT value FROM json_each(?))")
      .run(Date.now()+120000,owner,JSON.stringify(rows.map(r=>r.id))).changes;
    if (!changed) return;
    try {
      const receipt=await deliver(message);
      s=recordReport(db,owner,s.generation,typeof receipt==='string'?receipt:id);
      db.prepare("UPDATE local_work SET delivery='sent' WHERE owner=? AND delivery='sending'").run(owner);
    } catch {
      db.prepare("UPDATE local_work SET delivery='uncertain' WHERE owner=? AND delivery='sending'").run(owner);
      pauseLocal(db,owner);
      return;
    }
    if (s.state==='paused') await stop();
    return;
  }
  // During quiet hours keep a bounded backlog, without counting unsent reports.
  if (!deliver && rows.length>=4) return;
  if (!canStart) return;
  const item=db.prepare("SELECT * FROM local_work WHERE owner=? AND phase='ready' AND next<=? ORDER BY rowid LIMIT 1").get(owner,Date.now());
  if (!item) return;
  const {snapshot,...args}=JSON.parse(item.args);
  const p=args.project;
  const valid=()=>{
    check(p);
    if (!config.reviewedProjects.has(p) || scope(config,p)!==item.scope) throw Error();
  };
  const defer=(reason,retry=false)=>{
    const wait=retry && item.tries<2;
    db.prepare("UPDATE local_work SET phase=?,tries=tries+1,next=?,reason=? WHERE id=? AND phase='ready'")
      .run(wait?'ready':'done',Date.now()+3600000,reason,item.id);
  };
  if (scope(config,p)!==item.scope || !config.reviewedProjects.has(p)) return defer('Изменились условия проекта.');
  valid();
  let probe;
  try { probe=await (options.probe??preflight)(db,config,args,valid); }
  catch { return defer('Не удалось проверить материалы проекта.'); }
  valid();
  if (!probe.ready) {
    const reasons={quota:'Резерв подписки не подтверждён. Повторить проверку лимитов позже.',busy:'Исполнитель занят.',
      conflict:'Есть пересечение с готовыми правками. Сначала сверить кандидаты.'};
    return defer(reasons[probe.reason]??'Предварительная проверка отклонила запуск.', ['quota','busy'].includes(probe.reason));
  }
  if (snapshot && probe.revision!==snapshot) return defer('Ветка изменилась. Нужен свежий план.');
  if (probe.warnings?.length) return defer('Нужна сверка зависимостей тестов.');
  if (!db.prepare("UPDATE local_work SET phase='claim',next=? WHERE id=? AND phase='ready'").run(Date.now()+120000,item.id).changes) return;
  try {
    await launch(db,config,owner,args,valid,options.manage,options.budget,undefined,item.id,snapshot);
  } finally {
    db.prepare("UPDATE local_work SET phase='done',reason='Задание не создано. Проверь существующую работу.' WHERE id=? AND phase='claim'").run(item.id);
  }
}
