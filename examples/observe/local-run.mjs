import { createHash, randomUUID } from 'node:crypto';
import { decideReminder, releaseUnstarted, awayAllowed, awaySchema, awayRun, awayGrant, stopAway, localState, resumeLocal, pauseLocal, acknowledgeLocal, recordReport } from './local-lease.mjs';
import { confirmedReceipt } from './events.mjs';
import { launch, preflight } from './jobs.mjs';
import { quotaCause, quotaMessages } from './limits.mjs';
import { checkIssue, knownIssue, skippedText, confirmedNoChange, combinedText, validTest } from './checks.mjs';
import { readSnapshot } from './review.mjs';
import { sensitive, validPath, gitFor, readBase } from './checkout.mjs';
import { initiativeCard, initiativeRole } from './rmj.mjs';
import { boardCard, roadCurrent, syncRoad } from './journal.mjs';
import { unit } from './units.mjs';
import { digest as scopeDigest, linkLocalPlan, stepStatus } from './assignment.mjs';

import { notifyHealth, localScope as scope, refusalReasons, awaitingReview, idleSchema, idleStatus, preference, trusted, seriesProject, idleAllowed, discover, collectIdle, notifyIdleResults, confirmLocalDelivery, digest, idleBusy, formatLocal, refillAway, nextSearch, sourcePairs, workFields, reviewFacts } from './idle-initiative.mjs';

export function localSchema(db) {
  idleSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS local_work(
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, args TEXT NOT NULL,
    phase TEXT DEFAULT 'ready', job TEXT UNIQUE, next INTEGER DEFAULT 0, tries INTEGER DEFAULT 0,
    reason TEXT DEFAULT '', delivery TEXT, receipt TEXT, analysis_id TEXT, away TEXT, road TEXT, UNIQUE(owner,scope,args));
    CREATE INDEX IF NOT EXISTS local_queue ON local_work(owner,phase,delivery,next);
    CREATE TABLE IF NOT EXISTS local_plans(id TEXT PRIMARY KEY,owner TEXT NOT NULL,goal TEXT NOT NULL,
      project TEXT NOT NULL,revision TEXT NOT NULL,initiative INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS local_steps(plan TEXT,position INTEGER,work TEXT UNIQUE,prerequisites TEXT,
      PRIMARY KEY(plan,position));
    CREATE TABLE IF NOT EXISTS local_reminders(owner TEXT,generation INTEGER,receipt TEXT,PRIMARY KEY(owner,generation));
    CREATE TABLE IF NOT EXISTS local_stop_notice(owner TEXT,generation INTEGER,PRIMARY KEY(owner,generation));
    CREATE TABLE IF NOT EXISTS local_stop_delivery(owner TEXT,generation INTEGER,state TEXT,receipt TEXT,PRIMARY KEY(owner,generation));
    CREATE TABLE IF NOT EXISTS local_idle_start_notice(job TEXT PRIMARY KEY);
    CREATE TRIGGER IF NOT EXISTS local_suppress AFTER INSERT ON events
      WHEN EXISTS(SELECT 1 FROM local_work WHERE job=new.job_id)
      BEGIN UPDATE events SET announced=1 WHERE id=new.id; END;`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('local_work') WHERE name='receipt'").get())
    db.exec('ALTER TABLE local_work ADD COLUMN receipt TEXT');
  awaySchema(db);
}

// Fixed scope from the owner, not instructions from repository text.
// A single goal selects at most three source/test pairs from one snapshot.
// The durable identity belongs to the plan, never to the chat turn or its permissions.
// Only local_work owns dispatch, retries and delivery. Dependency checks
// combine proposals in the worker's temporary checkout, never in the owner's branch.
function enqueuePlan(db,config,owner,project,goal,base,steps,initiative=false,key,recovery) {
  const identity=JSON.stringify([owner,scope(config,project),project,base.revision,goal,steps,initiative]);
  const id=createHash('sha256').update(identity).digest('hex').slice(0,24);
  db.exec('BEGIN IMMEDIATE');
  try {
    // Atomically consume the single-use instruction with the queue insertion.
    if (recovery && !db.prepare(`UPDATE assignment_runs SET inspection=NULL,state='waiting',due=0
        WHERE assignment=? AND binding=? AND state=? AND gateway=? AND inspection=? AND attempts=? AND due=?
        AND EXISTS(SELECT 1 FROM assignment_progress a WHERE a.id=assignment_runs.assignment AND a.owner=? AND a.state='open' AND a.binding=assignment_runs.binding)
        AND EXISTS(SELECT 1 FROM local_leases WHERE owner=? AND state='active' AND generation=? AND expires>?)
        AND NOT EXISTS(SELECT 1 FROM atlas_stop)`)
        .run(recovery.assignment,key,recovery.state,recovery.gateway,recovery.inspection,recovery.attempts,recovery.due,
          owner,owner,JSON.parse(recovery.inspection).generation,Date.now()+1800000).changes) {
      db.exec('ROLLBACK');
      return;
    }
    const fresh=db.prepare('INSERT OR IGNORE INTO local_plans(id,owner,goal,project,revision,initiative) VALUES(?,?,?,?,?,?)')
      .run(id,owner,goal,project,base.revision,Number(initiative)).changes;
    if (fresh) for (const [index,step] of steps.entries()) {
      const row=randomUUID();
      const {after=[],...spec}=step;
      const insert=db.prepare('INSERT INTO local_work(id,owner,scope,args,phase) VALUES(?,?,?,?,?) ON CONFLICT(owner,scope,args) DO NOTHING')
        .run(row,owner,scope(config,project),JSON.stringify(spec),after.length?'waiting':'ready');
      if (!insert.changes) db.prepare("INSERT INTO local_work(id,owner,scope,args,phase,reason) VALUES(?,?,?,?,'done',?)")
        .run(row,owner,scope(config,project),JSON.stringify({...spec,duplicateIn:id}),
          'Шаг уже зарегистрирован. Сверить предыдущий результат.');
      db.prepare('INSERT INTO local_steps(plan,position,work,prerequisites) VALUES(?,?,?,?)')
        .run(id,index+1,row,JSON.stringify(after));
    }
    if (key) linkLocalPlan(db,owner,key,id);
    db.exec('COMMIT');
    return {id,queued:!!fresh,localOnly:true};
  } catch(e) { db.exec('ROLLBACK'); throw e; }
}

// Optional checkpoint for unfinished analysis. Save paths and a revision,
// never file contents, a command, credentials or a reusable access grant.
function checkpointScope(db,config,owner,{project,files,task},optional) {
  if (!config.fullAccess || !config.directLaunch || !config.reviewedProjects.has(project) ||
      !Object.hasOwn(config.projects,project) || !Array.isArray(files) || !files.length ||
      files.length>4 || new Set(files).size!==files.length || !files.every(validPath) ||
      (task!==undefined && (typeof task!=='string' || !task.trim() || task.length>750 || sensitive.test(task))))
    throw Error('Invalid read-only checkpoint');
  const settings=config.projects[project];
  const lease=localState(db,owner);
  if (lease.state!=='active' || lease.expires<=Date.now()+1800000 || 'rmjProfile' in settings) {
    // Lack of background time cannot revoke a separately authorized foreground turn.
    if (optional) return;
    throw Error('Inactive plan');
  }
  const expected=scope(config,project);
  return ({revision,branch})=>{
    const current=localState(db,owner);
    if (current.state!=='active' || current.generation!==lease.generation || current.expires<=Date.now()+1800000 ||
        !config.reviewedProjects.has(project) || branch!==settings.trustedBranch || scope(config,project)!==expected)
      throw Error('Checkpoint changed');
    return JSON.stringify({project,files,task,revision,generation:lease.generation,scope:scopeDigest(expected)});
  };
}

export async function inspectionCheckpoint(db,config,owner,request,optional=false) {
  const save=checkpointScope(db,config,owner,request,optional);
  if (!save) return;
  return save(await readSnapshot('inspection',[config.projects[request.project].root,request.files]));
}

// Test recovery must claim the saved operation before yielding. Keep the executable input limit.
export function checkpointTest(db,config,owner,{project,tests}) {
  if (!Array.isArray(tests) || tests.length!==1 || !validTest(tests[0])) throw Error('Invalid test');
  const save=checkpointScope(db,config,owner,{project,files:tests});
  return save(readBase(config.projects[project].root,tests));
}

export async function resumeInspection(db,config,owner,row,guard,goal,items,allowPlan) {
  const request=JSON.parse(row.inspection);
  const {project,files,revision,generation}=request;
  if (!config || !allowPlan) return {deferred:true};
  const permitted=()=>config.fullAccess && config.directLaunch && config.reviewedProjects.has(project) &&
    guard(project)!==false && scopeDigest(scope(config,project))===request.scope;
  const revoked={reason:'изменились права или настройки сохранённого анализа'};
  if (!permitted()) return revoked;
  const lease=localState(db,owner);
  if (lease.state==='paused' && lease.reason==='paused') return {deferred:true};
  if (lease.state!=='active' || lease.generation!==generation || lease.expires<=Date.now()+1800000)
    return {reason:'истёк допуск к сохранённому анализу'};
  const settings=config.projects[project];
  const base=await readSnapshot('inspection',[settings.root,files,{revision,branch:settings.trustedBranch}]);
  if (!permitted()) return revoked;
  const task=(request.task || goal).replace(/\s+/gu,' ').trim();
  const remaining=items.map(i=>i.title.replace(/\s+/gu,' ').trim()).join(' · ');
  const instruction=task+' · Проверить по файлам и привести конкретные результаты по каждому пункту: '+remaining;
  if (instruction.length>1000 || sensitive.test(instruction)) return {reason:'нельзя безопасно передать все критерии анализа'};
  localSchema(db);
  const plan=enqueuePlan(db,config,owner,project,'Проверка материалов · '+task.slice(0,180),base,
    [{project,files,task:instruction,mode:'analysis',agent:'auto',snapshot:revision}],false,row.binding,row);
  return {deferred:true,plan:plan?.id};
}

function persistentPlan(db,config,owner,{project,task,steps},key) {
  const settings=config.projects[project];
  const clean=(v,max)=>typeof v==='string' && v.trim() && v.length<=max && !sensitive.test(v) && !/[\p{Cc}\p{Cf}]/u.test(v);
  if (!settings || !config.reviewedProjects.has(project) || 'rmjProfile' in settings ||
      !clean(task,240) || !Array.isArray(steps) || !steps.length || steps.length>12) throw Error('Invalid plan');
  const base=readBase(settings.root,[]);
  if (base.branch!==settings.trustedBranch) throw Error('Branch changed');
  const paths=(v,check,min=1)=>Array.isArray(v) && v.length>=min && v.length<=4 && v.every(check);
  const used=new Set();
  const specs=steps.map(({task:step,acceptance,files,tests,after=[],create=[],context=[],mode='develop'},i)=>{
    if (!clean(step,320) || !clean(acceptance,260) || !paths(files,validPath) ||
        (mode==='analysis' ? tests!==undefined || create.length || context.length : mode!=='develop' || !paths(tests,validTest)) ||
        !paths(create,validPath,0) || !paths(context,validPath,0) || !Array.isArray(after) ||
        after.length>i || !after.every(n=>Number.isInteger(n) && n>0 && n<=i)) throw Error('Invalid step');
    if (mode==='analysis') {
      if (new Set(files).size!==files.length) throw Error('Duplicate source');
      return {project,task:step.trim()+' · Критерий: '+acceptance.trim(),files,mode,agent:'auto',snapshot:base.revision,after};
    }
    for (const path of [...files,...create]) {
      if (used.has(path)) throw Error('Overlapping steps');
      used.add(path);
    }
    return {project,task:step.trim()+' · Критерий: '+acceptance.trim(),
      files,tests,create,context,mode:'develop',agent:'auto',snapshot:base.revision,after};
  });
  return enqueuePlan(db,config,owner,project,task.trim(),base,specs,false,key);
}

function planRows(db,owner,id) {
  return db.prepare(`SELECT w.*,s.position,s.prerequisites,j.ref,j.state,j.result,j.edit FROM local_steps s
    JOIN local_work w ON w.id=s.work LEFT JOIN jobs j ON j.id=w.job AND j.owner=w.owner
    WHERE s.plan=? AND w.owner=? ORDER BY s.position`).all(id,owner);
}
function progressOf(plan,rows) {
  const steps=rows.map(row=>stepStatus(row,plan.initiative));
  const state=rows.some(r=>r.phase!=='done')?'active':steps.some(s=>s.state==='blocked')?'blocked':'ready_for_review';
  return {id:plan.id,project:plan.project,goal:plan.goal,revision:plan.revision,state,steps,localOnly:true,
    delivery:rows[0]?.delivery??null};
}
export function plans(db,owner,ref) {
  const list=ref ? db.prepare('SELECT * FROM local_plans WHERE owner=? AND id=?').all(owner,ref)
    : db.prepare('SELECT * FROM local_plans WHERE owner=? ORDER BY rowid DESC LIMIT 10').all(owner);
  return list.map(p=>progressOf(p,planRows(db,owner,p.id)));
}
export function advancePlans(db,owner) {
  const table=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  const assignmentTables=table.get('assignment_local_plans') && table.get('assignment_progress');
  const hasRuns=assignmentTables && table.get('assignment_runs');
  const pending=db.prepare(`SELECT DISTINCT p.* FROM local_plans p JOIN local_steps s ON p.id=s.plan
    JOIN local_work w ON s.work=w.id WHERE p.owner=? AND w.delivery IS NULL ORDER BY p.rowid`).all(owner);
  let final;
  for (const plan of pending) {
    const rows=planRows(db,owner,plan.id);
    for (const row of rows) {
      if (row.phase!=='waiting') continue;
      const required=JSON.parse(row.prerequisites).map(n=>rows[n-1]);
      if (required.some(r=>r.phase!=='done')) continue;
      const blocked=required.some(r=>stepStatus(r,plan.initiative).state==='blocked');
      row.phase=blocked?'done':'ready';
      row.reason=blocked?'Не выполнено условие предыдущего шага.':'';
      db.prepare("UPDATE local_work SET phase=?,reason=? WHERE id=? AND phase='waiting'").run(row.phase,row.reason,row.id);
    }
    if (rows.every(r=>r.phase==='done')) {
      if (hasRuns && db.prepare(`SELECT 1 FROM assignment_local_plans l JOIN assignment_runs r ON r.assignment=l.assignment
        WHERE l.plan=? AND r.state='paused'`).get(plan.id)) continue;
      const linked=assignmentTables && db.prepare(`SELECT 1 FROM assignment_local_plans l
        JOIN assignment_progress a ON a.id=l.assignment
        ${hasRuns?'LEFT JOIN assignment_runs r ON r.assignment=a.id':''}
        WHERE l.plan=? AND a.owner=? ${hasRuns?"AND (a.binding IS NOT NULL OR r.state IS NOT 'local_resumed')":''}`).get(plan.id,owner);
      if (linked) {
        db.prepare(`UPDATE local_work SET delivery='assignment' WHERE owner=? AND delivery IS NULL
          AND id IN (SELECT work FROM local_steps WHERE plan=?)
          AND NOT EXISTS (SELECT 1 FROM local_steps s JOIN local_work w ON w.id=s.work
            WHERE s.plan=? AND (w.owner<>? OR w.phase<>'done'))
          AND EXISTS (SELECT 1 FROM assignment_local_plans l JOIN assignment_progress a ON a.id=l.assignment
            WHERE l.plan=? AND a.owner=?)`).run(owner,plan.id,plan.id,owner,plan.id,owner);
      } else if (!final && rows.every(r=>!r.delivery)) final={plan,rows};
    }
  }
  return final;
}

function planGoal(db,config,owner,{project,task,files},key) {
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
  for (const [source,test] of sourcePairs(paths,Array.isArray(files)?files:[])) {
    if (files?.length && !files.includes(source)) continue;
    selected.push({source,test,score:Number(recent.has(source)||recent.has(test))});
  }
  selected.sort((a,b)=>b.score-a.score);
  const seen=new Set();
  const choice=selected.filter(({source})=>!seen.has(source) && seen.add(source)).slice(0,3);
  if (!choice.length) return {localOnly:true,items:[],reason:'no_matching_tests'};
  const steps=choice.map(({source,test})=>({project,task:task.trim()+' · '+source+
    '. Найди и исправь только конкретный дефект в рамках цели. Не меняй интерфейс, права или правила доступа. Если доказательств нет — верни пустой edits. Кратко опиши вывод.',
    files:[source],tests:[test],mode:'develop',agent:'auto',snapshot:base.revision}));
  const result=enqueuePlan(db,config,owner,project,task.trim(),base,steps,true,key);
  return {...result,items:result.queued?choice.map(c=>c.source):[],reason:result.queued?null:'already_planned'};
}

function seriesCurrent(db,config,run) {
  return run.grant_hash===awayGrant(db,run.owner) && seriesProject(db,config,run.owner,run.project,run.scope);
}
export function localControl(db,config,owner,args,key) {
  localSchema(db);
  const s=localState(db,owner);
  if (args.action==='localStatus') {
    const run=awayRun(db,owner);
    const series=run?.state==='active' && seriesCurrent(db,config,run);
    return {...s,...(series?{away:awayTiming(run,openCards(db,run)[0])}:{}),
    stopDelivery:db.prepare(`SELECT coalesce(d.state,'uncertain') state,d.receipt FROM local_stop_notice n
      LEFT JOIN local_stop_delivery d USING(owner,generation) WHERE n.owner=? AND n.generation=?`).get(owner,s.generation),initiative:idleStatus(db,owner,config),lastConfirmedAt:s.expires == null ? null : s.expires-7*24*60*60*1000,plans:plans(db,owner,args.ref),
    notice:['reports','expired'].includes(s.reason) ? stopText(s) : undefined,items:db.prepare(
    'SELECT w.phase,w.reason,w.delivery,j.ref,j.state FROM local_work w LEFT JOIN jobs j ON w.job=j.id AND j.owner=w.owner WHERE w.owner=? ORDER BY w.rowid DESC LIMIT 20').all(owner)};
  }
  if (args.action==='localPause') return pauseLocal(db,owner);
  if (!config.fullAccess || !config.directLaunch || db.prepare('SELECT 1 FROM atlas_stop').get()) throw Error();
  if (args.action==='localPreference') return preference(db,owner,args,config);
  if (args.action==='localResume') {
    if (s.state==='active' && s.expires-Date.now()>1800000) return s;
    db.prepare("UPDATE local_work SET delivery='uncertain' WHERE owner=? AND delivery='sending' AND next<=?").run(owner,Date.now());
    return resumeLocal(db,owner);
  }
  if (args.action==='localAck') return acknowledgeLocal(db,owner);
  if (args.action==='persistentPlan' && s.state==='active') return persistentPlan(db,config,owner,args,key);
  if (args.action==='localGoal' && s.state==='active') return planGoal(db,config,owner,args,key);
  const {project,task,files,tests,create,context}=args;
  const settings=config.projects[project];
  if (args.action!=='localPlan' || s.state!=='active' || !settings || !config.reviewedProjects.has(project) ||
      'rmjProfile' in settings || !task?.trim() || sensitive.test(task) || !files?.length || !tests?.length) throw Error();
  const spec={project,task,files,tests,create,context,mode:'develop',agent:'auto'};
  const changes=db.prepare(`INSERT OR IGNORE INTO local_work(id,owner,scope,args) VALUES(?,?,?,?)`)
    .run(randomUUID(),owner,scope(config,project),JSON.stringify(spec)).changes;
  return {queued:!!changes,localOnly:true};
}


// Only an exact, personal control can propose a series. A proposal is not
// permission. The model's tool schema deliberately has no "away" action.
export function awayPhrase(text) {
  if (typeof text!=='string' || text.length>240 || /[\r\n]/.test(text)) return;
  const value=text.trim().replace(/[.!]$/,'').replace(/ +/g,' ')
    .replace(/^(?:терра|terra), /iu,'').replace(/^пожалуйста,? |,? пожалуйста$/giu,'');
  if (/^(?:статус работы без меня|что сделано без меня|как ид[её]т работа без меня)\??$/iu.test(value)) return 'away';
  const report=value.replace(/,? пока меня не было\??$/iu,' без меня');
  if (/^(?:(?:покажи )?(?:журнал|итоги) работы без меня|что (?:ты )?успела? сделать без меня|что ты сделала? без меня|чем ты занимал(?:ся|ась) без меня)\??$/iu.test(report)) return 'away log';
  const stop=value.replace(/^я вернул(?:ся|ась)[,.!]? |, я вернул(?:ся|ась)$/giu,'');
  if (/^(?:стоп|остановись|(?:останови|прекрати|отмени) (?:работу без меня|серию задач)|(?:хватит|перестань) работать без меня)$/iu.test(stop) ||
      /^(?:останови|отмени|заверши|выключи) режим (?:без меня|поработай без меня|[«„“"]поработай без меня[»“”"])$/iu.test(stop)) return 'away stop';
  if (/^включи режим [«„“"]поработай без меня[»“”"]$/iu.test(value)) return 'away choose';
  const plan=value.replace(/^поработай,? пока меня нет,?(?= |$)/iu,'поработай без меня')
    .replace(/^поработай ((?:над|по) [^,]{1,80}),? пока меня нет$/iu,'поработай без меня $1');
  const ask=/^поработай без меня(?: (?:над |по )?(?:проект(?:ом|у)? )?([a-z0-9][a-z0-9_.-]{0,62}))?$/iu.exec(plan);
  if (ask) return ask[1]?'away plan '+ask[1]:'away choose';
}
export const awayCommand=/^away(?: (?:choose|plan ([a-zA-Z0-9][\w.-]{0,62})|(start|stop)(?: ([a-f0-9]{16}))?|log(?: ([1-9]\d{0,8}|AW\.[0-9a-f]{16}))?))?$/;


const awayLabels={
  owner:'Новых запусков не будет.',pause:'Локальная работа приостановлена.',access:'Доступ изменился. Для нового старта потребуется подтверждение.',
  search:'Проверяю остальные файлы проекта.',board:'Сначала сверю запись в дорожной карте.',empty:'Новых оснований пока нет. Продолжу поиск автоматически.',
  quota:'Жду доступного лимита.',project:'Сверю проект перед повтором.',hours:'Жду разрешённого времени работы.',
  foreground:'Сначала завершу ваше поручение.',waiting:'Жду свободного исполнителя.'
};
export const localTime=ms=>new Date(ms).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'long',hour:'2-digit',minute:'2-digit'});

function awayTiming(run,item,now=Date.now()) {
  const waiting=item?.phase==='ready' && item.retry>now;
  const refusal=waiting && Object.keys(refusalReasons).find(key=>refusalReasons[key]===item.reason);
  const reason=run.reason || (waiting ? refusal || 'deferred' : '');
  const due=waiting ? Math.max(item.retry,run.due) : nextSearch(run);
  return {project:run.project,reason,due,waiting,command:'/atlas away'};
}

// Returning to a series should not require scrolling back through chat.
// Only display controller evidence for an outstanding review in this series.
function latestReview(db,run,title) {
  const row=db.prepare(`SELECT a.id,j.ref,${workFields} FROM local_work w
    JOIN local_work a ON a.id=coalesce(w.analysis_id,w.id) AND a.owner=w.owner AND a.away=w.away
    JOIN jobs j ON j.id=w.job AND j.owner=w.owner
    JOIN idle_history h ON h.id=w.id AND h.owner=w.owner
    WHERE w.owner=? AND w.away=? AND a.road='closed' AND h.kind='REVIEW' AND j.state='review'
    ORDER BY h.at DESC,h.rowid DESC LIMIT 1`).get(run.owner,run.id);
  if (!row || !/^[a-f0-9]{10}$/.test(row.ref)) return;
  const facts=reviewFacts(row);
  return ['\n'+title(facts.title)+' · '+boardCard(row.id),facts.reproduced,facts.tests,facts.detected,
    '/atlas status '+row.ref].filter(Boolean).join('\n');
}

function subjectOf(row) {
  const name=JSON.parse(row.args).files[0].split('/').pop().split('.')[0];
  return sensitive.test(name)?'':name.replace(/[^\p{L}\d-]/gu,' ').replace(/-/g,' ').replace(/ +/g,' ').trim().slice(0,40);
}

const historySize=5;
// A button names the first visible card, never a moving page number.
// The short reference is only a locator. Read access is checked again.
function journalLink(db,run,skip=0) {
  const row=db.prepare("SELECT id FROM local_work WHERE owner=? AND away=? AND road='closed' ORDER BY rowid DESC LIMIT 1 OFFSET ?")
    .get(run.owner,run.id,skip);
  return row?'away log '+boardCard(row.id):'away log';
}

// The worker and the roadmap commit at different times. Never show a
// finished job as queued or count an unsaved result in the page cursor.
function awaitingRoad(row) {
  return JSON.parse(row.road).hash && (row.delivery!=='internal' || row.kind) &&
    (row.phase==='done' || row.phase==='bound' && ['completed','review','failed','blocked'].includes(row.state));
}
function pendingResults(rows) {
  return rows.filter(awaitingRoad).map(row=>{
    const ref=row.state==='review' && /^[a-f0-9]{10}$/.test(row.ref) ? '\n/atlas status '+row.ref : '';
    return ['⏳ Ждёт записи в RMJ',subjectOf(row),boardCard(row.id)].filter(Boolean).join(' · ')+ref;
  }).join('\n');
}

function awayLog(db,run,channel,page) {
  const {n,above}=db.prepare(`SELECT count(*) n,count(*) FILTER (WHERE rowid>?) above
    FROM local_work WHERE owner=? AND away=? AND road='closed'`).get(run.anchor??null,run.owner,run.id);
  const skip=run.anchor==null?(Number(page??1)-1)*historySize:above;
  const pending=!skip && run.anchor==null ? pendingResults(openCards(db,run)) : '';
  if (!n) return {text:pending ? pending+'\n\nСтатус · /atlas away' : 'Завершённых карточек пока нет. Статус · /atlas away'};
  if (skip>=n) return {text:'Такой страницы нет. С начала · /atlas away log'};
  const rows=seriesCards(db,run,skip);
  const more=rows[historySize];
  const position=skip%historySize ? (skip+1)+'–'+Math.min(n,skip+historySize)+' из '+n :
    (1+skip/historySize)+' из '+Math.ceil(n/historySize);
  const bold=text=>channel==='telegram'?'**'+text+'**':text;
  const lines=rows.slice(0,historySize).map(row=>{
    const ref=/^[a-f0-9]{10}$/.test(row.ref)?'/atlas status '+row.ref:'';
    const name=subjectOf(row);
    const count=row.passed??row.passedCount;
    const verified=Number.isSafeInteger(count) && count>0;
    const review=row.kind==='REVIEW';
    const accepted=review && row.state==='merged';
    const available=review && row.state==='review';
    const clean=row.kind==='NO_CHANGE';
    const icon=available?'📋':clean && row.skipped?'◐':clean || accepted?'✅':row.kind==='BLOCKED'?'⚠️':'⏹';
    const result=clean ? (verified?'Тестов пройдено · '+count+' · без правок':'Проверено без правок') :
      available ? reviewFacts(row).title+' · на проверке' :
      accepted ? 'Применено локально' : review ? (row.state==='discarded'?'Отклонено':'Подробности в RMJ') :
      row.kind==='BLOCKED' ? knownIssue(row.reason)??'Проверку подтвердить не удалось.' :
      run.state==='stopped' ? 'Остановлено' : 'Нет подтверждённого результата';
    return [icon+' '+bold(name || 'Задача')+' · '+boardCard(row.id),result,skippedText(row.skipped),
      (available || row.kind==='BLOCKED') && ref].filter(Boolean).join('\n');
  });
  const actions=[];
  if (skip) actions.push(['Новее',journalLink(db,run,Math.max(0,skip-historySize)),'primary']);
  actions.push(['Статус','away','primary']);
  if (more) actions.push(['Ранее','away log '+boardCard(more.id),'primary']);
  const footer=run.anchor!=null?'Текущая серия · /atlas away':
    ['/atlas away',more && '/atlas away log '+(2+skip/historySize)].filter(Boolean).join(' · ');
  return {text:['📒 '+bold('Журнал · '+run.project)+' · '+position,pending,...lines,footer].filter(Boolean).join('\n\n'),actions};
}

function awayStatus(db,run,channel) {
  const title=text=>channel==='telegram'?'**'+text+'**':text;
  // Bound memory use even for a series left running for months.
  const recorded="(w.road='closed' OR CASE WHEN json_valid(w.road) THEN json_extract(w.road,'$.hash') IS NOT NULL END)";
  const totals=db.prepare(`SELECT count(*) FILTER(WHERE ${recorded}) tasks,
      count(*) FILTER(WHERE w.road='closed') closed,
      count(*) FILTER(WHERE w.road='closed' AND w.skipped>0) partial,
      count(*) FILTER(WHERE h.kind='REVIEW' AND j.state='review') review,
      count(*) FILTER(WHERE h.kind='REVIEW' AND j.state='merged') applied,
      count(*) FILTER(WHERE h.kind='REVIEW' AND j.state='discarded') declined,
      count(*) FILTER(WHERE h.kind='NO_CHANGE') clean,
      count(*) FILTER(WHERE h.announced=-1) lost,
      count(*) FILTER(WHERE h.kind='BLOCKED') blocked,
      count(*) FILTER(WHERE w.reason='Серия остановлена.' AND (${recorded} OR w.analysis_id IS NOT NULL)) cancelled
    FROM local_work w LEFT JOIN idle_history h ON h.id=w.id AND h.owner=w.owner
    LEFT JOIN jobs j ON j.id=w.job AND j.owner=w.owner WHERE w.owner=? AND w.away=?`).get(run.owner,run.id);
  const active=run.state==='active';
  const rows=openCards(db,run);
  const pending=pendingResults(rows);
  const open=active?rows.filter(row=>!awaitingRoad(row)):[];
  const item=open[0];
  const now=Date.now();
  const {waiting,due,reason}=awayTiming(run,item,now);
  const deferred=open.filter(card=>card.phase==='ready' && card.retry>now).length;
  const running=['claim','bound'].includes(item?.phase);
  const delay=due-now;
  const when=Math.ceil(delay/60000)<60 ? 'через '+Math.ceil(delay/60000)+' мин.' :
    '· '+localTime(Math.ceil(due/60000)*60000)+' МСК.';
  const mode=running && JSON.parse(item.args).mode;
  const phase=running ? (mode==='diagnostic'?'Запускаю тесты без правок':
    item.work!==item.id || mode==='develop'?'Проверяю код и тесты':'Изучаю задачу') :
    (awayLabels[reason] || refusalReasons[reason] || (waiting?'Проверка отложена.':
      pending?'Сверяю итог с дорожной картой.':open.length?'Продолжаю по списку.':'Подбираю следующую задачу.'));
  const last=totals.review && !pending && latestReview(db,run,title);
  const reviewing=active && reason==='empty' && JSON.parse(run.cursor??'null')?.reviewing;
  const text=[(active?'🌙 ':'⏹ ')+title(active?'Работа без меня':'Работа без меня остановлена')+' · '+run.project,
    active ? phase : awayLabels[run.reason]||'Остановлено.',
    active && !running && delay>0 && 'Следующая сверка '+when,
    pending && '\n'+pending,
    open.length && '\n'+open.map((r,i)=>{
      const source=subjectOf(r);
      return (i===0?(running?'Сейчас':'В очереди'):'Далее')+' · '+(source?source+' · ':'')+(JSON.parse(r.road).hash?boardCard(r.id):'жду записи в RMJ');
    }).join('\n'),
    '\n'+title('Карточек · '+totals.tasks),
    [totals.review && 'На проверку '+totals.review,totals.clean && 'Завершено без правок '+totals.clean,
      deferred && 'Пока отложено '+deferred].filter(Boolean).join(' · '),
    [totals.applied && 'Применено · '+totals.applied,totals.declined && 'Отклонено · '+totals.declined].filter(Boolean).join('   '),
    totals.partial && 'С пропусками · '+totals.partial,
    totals.blocked && 'Без подтверждённого результата · '+totals.blocked,
    totals.cancelled && 'Остановлено · '+totals.cancelled,
    totals.lost && 'Есть отчёт без квитанции. Проверьте чат перед повтором.',
    last,
    reviewing && 'При поиске пропустил файлы, по которым уже есть предложения на проверке.',
    (reviewing || totals.review && (!last || totals.review>1)) && '/atlas list review',
    (totals.closed || pending) && 'Карточки и результаты · /atlas away log',
    active?'\nСтоп · /atlas away stop':'\nНовая серия · /atlas away plan '+run.project].filter(Boolean).join('\n');
  const actions=active?[['Обновить','away','primary'],['Остановить','away stop '+run.id,'danger']]:[];
  if (totals.closed) actions.push(['Журнал',journalLink(db,run),'primary']);
  else if (reviewing) actions.push(['На проверке','list review']);
  return {text,actions:actions.length?actions:undefined};
}

export function awayControl(db,readConfig,owner,command,channel,board,guard) {
  const parsed=awayCommand.exec(command);
  if (!parsed) return;
  localSchema(db);
  const [,requested,action,id,page]=parsed;
  const now=Date.now();
  guard();
  let run=awayRun(db,owner);
  if (action==='stop') {
    if (!run || id && run.id!==id || !stopAway(db,owner,'owner',run.id))
      return {text:'Эта серия уже не активна. Статус · /atlas away'};
    if (run.state==='pending') return {text:'Предложение отменено. Работа не начиналась.'};
  }
  // Stop is already durable. A missing profile must never block revocation
  // or turn a successful stop into a refusal while rendering the summary.
  const stopped={text:'⏹ Работа без меня остановлена. Новых запусков не будет.\nИтоги · /atlas away'};
  let config;
  try { config=typeof readConfig==='function'?readConfig():readConfig; }
  catch (error) {
    if (action==='stop') return stopped;
    throw error;
  }
  const grant=awayGrant(db,owner);
  const access=grant && config?.fullAccess && config.directLaunch;
  if (!access) {
    if (action==='stop') return stopped;
    throw Error();
  }
  const suitable=p=>seriesProject(db,config,owner,p);
  const readable=r=>seriesCurrent(db,config,r);
  if (action==='stop') {
    try {
      if (readable(run)) {
        collectIdle(db,config,owner,guard,scope,run.id);
        return awayStatus(db,{...run,state:'stopped',reason:'owner'},channel);
      }
    } catch { /* No details without a current scope and verified history. */ }
    return stopped;
  }
  if (run && !readable(run)) {
    stopAway(db,owner,'access',run.id);
    run=undefined;
  }
  const latest=()=>db.prepare('SELECT * FROM away_runs WHERE owner=? AND started IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(owner);
  if (command.startsWith('away log')) {
    let target;
    if (page?.startsWith('AW.')) {
      const matches=db.prepare(`SELECT r.*,w.rowid anchor FROM local_work w
        JOIN away_runs r ON r.id=w.away AND r.owner=w.owner
        WHERE w.owner=? AND w.road='closed' AND r.started IS NOT NULL
          AND substr(replace(w.id,'-',''),1,16)=? LIMIT 2`).all(owner,page.slice(3));
      if (matches.length===1) target=matches[0];
    } else target=run?.state==='active'?run:latest();
    return target && readable(target) ? awayLog(db,target,channel,page) :
      {text:'Журнал для этого проекта недоступен. Статус · /atlas away'};
  }
  if (run?.state==='active') return awayStatus(db,run,channel);
  const ttl=10*60000;
  if (run && (run.created+ttl<=now || run.created>now)) { stopAway(db,owner,'expired',run.id);run=undefined; }
  if (action==='start') {
    const stale={text:'Подтверждение устарело. Запросите новый план · /atlas away'};
    if (!id || run?.id!==id || run.state!=='pending') return stale;
    if (board(config,run.project)!==run.board) return stale;
    guard();
    if (grant!==awayGrant(db,owner)) throw Error();
    const started=db.prepare(`UPDATE OR IGNORE away_runs SET state='active',started=?
      WHERE owner=? AND id=? AND state='pending' AND created>? AND created<=?`)
      .run(now,owner,id,now-ttl,now).changes;
    return started ? awayStatus(db,{...run,state:'active'},channel)
      : {text:'Запуск не состоялся. Проверьте текущую серию · /atlas away'};
  }
  if (!requested) {
    const previous=latest();
    const recent=new Map(db.prepare('SELECT project,max(updated) at FROM jobs WHERE owner=? GROUP BY project')
      .all(owner).map(row=>[row.project,row.at]));
    const projects=Object.keys(config.projects).filter(suitable)
      .sort((a,b)=>(recent.get(b)??0)-(recent.get(a)??0)||a.localeCompare(b));
    if (command==='away choose') {
      const picked=projects.slice(0,24).find(p=>board(config,p));
      if (picked) return awayControl(db,config,owner,'away plan '+picked,channel,board,guard);
    }
    const list=projects.slice(0,6).map(p=>'/atlas away plan '+p).join('\n');
    const more=projects.slice(6,24).join(', ');
    return {text:[previous && readable(previous)
        ? awayStatus(db,previous,channel).text : 'Работа без меня · выключена',
      list?'Выберите проект. Сначала покажу условия.':!initiativeRole(config)?'Профиль не разрешает инициативы координатора. Настройки не изменены.':
        'Нужен разрешённый локальный проект с тестами. Проверьте доступ и настройки инициатив.',list,more && 'Другие проекты · '+more].filter(Boolean).join('\n\n')};
  }
  const matches=Object.keys(config.projects).filter(name=>name.toLowerCase()===requested.toLowerCase());
  const project=Object.hasOwn(config.projects,requested)?requested:matches.length===1?matches[0]:undefined;
  if (!project || !suitable(project)) return {text:'Проект недоступен для этой работы. Список · /atlas away'};
  const target=board(config,project);
  if (!target) return {text:'Дорожная карта недоступна для записи. Без карточки работа не начнётся.'};
  guard();
  if (grant!==awayGrant(db,owner)) throw Error();
  if (!run || run.project!==project || run.board!==target) {
    if (run) stopAway(db,owner,'changed',run.id);
    const token=randomUUID().replaceAll('-','').slice(0,16);
    db.prepare(`INSERT INTO away_runs(id,owner,project,scope,grant_hash,board,state,created)
      VALUES(?,?,?,?,?,?,'pending',?)`).run(token,owner,project,scope(config,project),grant,target,now);
    run={id:token};
  }
  const start='away start '+run.id;
  return {text:['🌙 Поработай без меня · '+project,
    'Подберу до трёх задач, буду проверять по одной и пополнять список до остановки.',
    (target==='new'?'Создам личную доску RMJ и карточки':'Добавлю карточки в RMJ')+' · projects/'+project+'/board',
    'Локальные проверки и предложения с ревью. Без слияния и отправки кода. Лимиты и тихие часы сохраняются.',
    'Подтверждение на 10 минут · /atlas '+start,'Другой проект · /atlas away\nОстановить · /atlas away stop'].join('\n\n'),
    actions:[['Начать',start,'success'],['Отмена','away stop '+run.id,'danger']]};
}

export function stopText(s) {
  return ['🛑🔴 АВТОНОМНАЯ РАЗРАБОТКА ОСТАНОВЛЕНА',
    s.reason==='reports'?'Пауза по прежнему правилу: 10 отчётов без ответа.':'7 суток без подтверждения владельца.',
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
    !ready && row.state!=='completed' && 'Этот пункт отложен; независимые задачи могут продолжаться.'
  ].filter(Boolean).join('\n');
}

// Forward one line only. formatLocal applies the same redaction to all channels.
function reportLine(value) {
  if (typeof value!=='string' || sensitive.test(value)) return '';
  const line=value.split(/\r?\n/,1)[0].trim();
  return /[\p{Cc}\p{Cf}`]/u.test(line) ? '' : line;
}

function localEvents(rows,plan) {
  return rows.map(row=>{
    const args=JSON.parse(row.args);
    const {state,reason,combined}=stepStatus(row,!!plan?.initiative);
    const kind=state==='reviewed'?'REVIEW':state==='inspected'?'RESEARCH':!plan && row.state==='completed'?'NO_CHANGE':'BLOCKED';
    const text=kind==='RESEARCH' ? reportLine(row.result) || 'Анализ завершён.' :
      kind==='REVIEW' ? (combined ? combinedText(combined) : plan?'Тесты и ревью пройдены.':'Кандидат подготовлен локально.') :
      kind==='NO_CHANGE' ? 'Изменений нет.' : 'Сверить результат.';
    return {kind,ref:row.ref,project:plan?.project ?? args.project,text,combined:!!combined,
      reason:kind==='BLOCKED' ? reportLine(reason) || 'Необходимо сверить состояние задания.' : undefined};
  });
}

export function leaseDecision(db,owner,control,messageId) {
  const match=/^lease (renew|pause) ([1-9]\d{0,14})$/.exec(control);
  if (!match) throw Error();
  const generation=Number(match[2]);
  const s=localState(db,owner);
  if (s.generation!==generation || s.state!=='active' ||
      !db.prepare("SELECT 1 FROM local_reminders WHERE owner=? AND generation=? AND receipt=?")
        .get(owner,generation,'telegram:'+messageId)) return 'Это напоминание уже недействительно.';
  const next=decideReminder(db,owner,generation,match[1]);
  if (next.state==='paused' && next.reason==='paused') return 'Автономная работа приостановлена.';
  return next.state==='active' && next.generation===generation+1
    ? 'Автономная работа продлена. Следующее подтверждение до '+localTime(next.expires)+' МСК.'
    : 'Это напоминание уже недействительно.';
}

export function expiryWarning(expires,now=Date.now()) {
  if (expires == null || expires<=now || expires-now>24*60*60*1000) return '';
  const time=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(expires));
  return `⚠️ Подтверждение истекает ${time} МСК.`;
}


function openCards(db,run) {
  const rows=seriesCards(db,run);
  // A deferred provider cannot block an independently runnable local
  // check. Keep its deadline, and never skip a live claim or another job.
  const now=Date.now();
  if (rows[0]?.phase==='ready' && rows[0].retry>now) {
    const next=rows.findIndex(r=>r.phase==='claim' || r.phase==='bound' ||
      r.phase==='ready' && r.retry<=now && JSON.parse(r.args).mode==='diagnostic');
    if (next>0) rows.unshift(...rows.splice(next,1));
  }
  return rows;
}
function seriesCards(db,run,skip) {
  const history=skip!==undefined;
  // Page the roadmap entries first. Looking for a linked implementation
  // on every skipped row makes older pages quadratic in the series length.
  const filter=history?"road='closed'":"road IS NOT NULL AND road<>'closed'";
  const order=history?'DESC':'ASC';
  return db.prepare(`WITH page AS (
    SELECT rowid AS position,* FROM local_work WHERE owner=? AND away=? AND ${filter}
    ORDER BY rowid ${order} LIMIT ? OFFSET ?)
    SELECT a.id,a.road,a.args,a.passed,a.skipped,coalesce(d.id,a.id) work,coalesce(d.phase,a.phase) phase,
    coalesce(d.reason,a.reason) reason,coalesce(d.next,a.next) retry,coalesce(d.delivery,a.delivery) delivery,h.kind,h.at,j.ref,j.state,
    ${workFields},CASE WHEN json_valid(j.edit) THEN json_extract(j.edit,'$.noChange') END AS noChange
    FROM page a LEFT JOIN local_work d ON d.analysis_id=a.id AND d.owner=a.owner AND d.away=a.away
    LEFT JOIN jobs j ON j.owner=a.owner AND j.id=CASE WHEN d.id IS NULL THEN a.job ELSE d.job END
    LEFT JOIN idle_history h ON h.owner=a.owner AND h.id=coalesce(d.id,a.id)
    ORDER BY a.position ${order}`)
    .all(run.owner,run.id,history?historySize+1:3,skip??0);
}

function roadItem(row,run,start=false) {
  const {mode,files:[source,test=source],snapshot:revision}=JSON.parse(row.args);
  const {failed,started,passed,skipped:direct,issue}=JSON.parse(row.road);
  const suite=mode==='diagnostic';
  const done=row.phase==='done' && row.delivery!=='idle';
  const review=row.kind==='REVIEW' && ['review','merged','discarded'].includes(row.state);
  const baseline=row.kind==='NO_CHANGE' && (row.state==='completed' || suite && !row.state) && Number.isSafeInteger(passed) && passed>0;
  const verified=baseline || !!(row.kind==='NO_CHANGE' && confirmedNoChange(row));
  const omitted=baseline?direct:row.skippedCount;
  const skipped=(verified || review) && Number.isSafeInteger(omitted) && omitted>0 ? omitted : null;
  const facts=review && reviewFacts(row);
  const tests=review ? [facts.reproduced,facts.tests && facts.tests+'.',facts.detected].filter(Boolean).join(' ') :
    verified ? ['Пройдено тестов · '+(baseline?passed:row.passedCount)+'.',skippedText(skipped)].filter(Boolean).join(' ') :
    suite?checkIssue(issue):undefined;
  const outcome=!done?null:review?'REVIEW':baseline?'PASS':verified?'NO_CHANGE':run.state==='stopped'?'STOP':
    ['NO_CHANGE','SKIP'].includes(row.kind)?row.kind:'BLOCKED';
  return {id:row.id,road:row.road,source,test,revision,failed,suite,started:started || (start?Date.now():undefined),
    outcome,verified,skipped,passed:baseline?passed:row.passedCount,notReproduced:row.noChange==='notReproduced',ref:row.ref,tests,finished:outcome?(row.at??run.ended??Date.now()):undefined};
}

// Batch routine checks. Reviewed edits and other actionable worker
// results have their own notice. Claim before handing off to the channel.
async function reportChecks(db,run,channel,deliver,check) {
  check();
  const ids=db.prepare(`UPDATE idle_history SET announced=-1 WHERE owner=? AND announced=0
    AND EXISTS (SELECT 1 FROM local_work w JOIN local_work a
      ON a.id=coalesce(w.analysis_id,w.id) AND a.owner=w.owner AND a.away=w.away
      WHERE w.id=idle_history.id AND w.owner=idle_history.owner AND w.away=? AND w.delivery='recorded'
        AND a.road='closed' AND (idle_history.kind='NO_CHANGE' OR
          idle_history.kind='BLOCKED' AND json_extract(w.args,'$.mode')='diagnostic'))
      RETURNING id`).all(run.owner,run.id).map(r=>r.id);
  if (!ids.length) return;
  const batch=JSON.stringify(ids);
  const rows=db.prepare(`SELECT a.passed,a.skipped,w.reason,h.kind FROM local_work w
    JOIN local_work a ON a.id=coalesce(w.analysis_id,w.id) AND a.owner=w.owner AND a.away=w.away
    JOIN idle_history h ON h.id=w.id AND h.owner=w.owner
    WHERE w.owner=? AND w.away=? AND w.id IN (SELECT value FROM json_each(?))`).all(run.owner,run.id,batch);
  const clean=rows.filter(r=>r.kind==='NO_CHANGE');
  const issues=new Map();
  for (const row of rows) if (row.kind==='BLOCKED') {
    const issue=knownIssue(row.reason)??'Проверку подтвердить не удалось.';
    issues.set(issue,1+(issues.get(issue)??0));
  }
  const total=clean.every(r=>Number.isSafeInteger(r.passed) && r.passed>0) && clean.reduce((n,r)=>n+r.passed,0);
  const partial=clean.filter(r=>r.skipped>0);
  const gaps=skippedText(partial.reduce((n,r)=>n+r.skipped,0),true);
  const heading='Проверки · '+run.project;
  const title=text=>channel==='telegram'?'**'+text+'**':text;
  const text=['🧪 '+title(heading),
    gaps ? 'Всего задач · '+rows.length : clean.length && 'Задач с пройденными тестами без правок · '+clean.length,
    gaps && clean.length>partial.length && '✅ Без пропусков · '+(clean.length-partial.length),
    gaps && '◐ С пропусками · '+partial.length,
    total && (gaps?'\n':'')+'Тестов пройдено · '+total,
    gaps,
    issues.size && '\n⚠️ '+title('Нужна сверка · '+(rows.length-clean.length)),
    ...[...issues].sort((a,b)=>b[1]-a[1]).slice(0,3).map(([issue,n])=>'• '+issue+(n>1?' × '+n:'')),
    issues.size && 'Сверьте отмеченные тесты в окружении проекта.',
    '\nКарточки RMJ · '+(channel==='telegram'?'`/atlas away log`':'/atlas away log'),
    'Продолжу поиск автоматически. Статус · '+(channel==='telegram'?'`/atlas away`':'/atlas away')].filter(Boolean).join('\n');
  try {
    check();
    const receipt=confirmedReceipt(await deliver(text,[['Журнал',journalLink(db,run),'primary'],['Статус','away','primary'],['Остановить','away stop '+run.id,'danger']]));
    confirmLocalDelivery(db,run.owner,batch,receipt);
  } catch { /* The unconfirmed receipt remains visible in status. */ }
}

// The board is a projection of durable work, never an input to the worker.
// Only a matching live owner may complete these writes. No permission is
// inherited by unrelated local plans, even when the ordinary lease is off.
async function seriesTurn(db,config,run,guard,deliver,options,execute) {
  const {owner,project}=run;
  const check=()=>{
    guard(project);
    if (!seriesCurrent(db,config,run) ||
        !db.prepare('SELECT 1 FROM away_runs WHERE owner=? AND id=? AND state=?').get(owner,run.id,run.state)) throw Error();
  };
  const delay=(reason,ms=0)=>db.prepare("UPDATE away_runs SET reason=?,due=? WHERE owner=? AND id=? AND state='active'")
    .run(reason,ms?Date.now()+ms:0,owner,run.id);
  const closing=run.state==='stopped';
  check();
  if (closing) {
    collectIdle(db,config,owner,check,scope,run.id);
    const cards=openCards(db,run);
    for (const card of cards) if (!JSON.parse(card.road).hash && !JSON.parse(card.road).next) {
      // Cancelled before the first file was created. Never start a board just to stop.
      db.prepare("UPDATE local_work SET road=NULL WHERE owner=? AND id=? AND away=? AND road=?")
        .run(owner,card.id,run.id,card.road);
    }
    const items=openCards(db,run).map(row=>roadItem({...row,phase:'done',delivery:'internal'},run));
    await syncRoad(db,config,run,items,check,options.roadctl);
    return;
  }
  if (!options.allowWork) { delay('hours');return; }
  if (run.reason==='board' && run.due>Date.now()) return;
  collectIdle(db,config,owner,check,scope,run.id);
  const cards=openCards(db,run);
  const save=async rows=>{
    try { await syncRoad(db,config,run,rows,check,options.roadctl); }
    catch { delay('board',300000);return false; }
    check();
    return true;
  };
  const changes=cards.filter(row=>row.phase==='done' || !JSON.parse(row.road).hash || JSON.parse(row.road).next);
  if (changes.length && !await save(changes.map(row=>roadItem(row,run)))) return;
  if (deliver) {
    const ids=db.prepare(`SELECT w.id FROM local_work w JOIN idle_history h USING(id,owner)
      JOIN local_work a ON a.id=coalesce(w.analysis_id,w.id) AND a.owner=w.owner AND a.away=w.away
      WHERE w.owner=? AND w.away=? AND a.road='closed' AND h.announced=0 AND w.delivery='recorded'
        AND (h.kind='BLOCKED' AND json_extract(w.args,'$.mode')<>'diagnostic' OR h.kind='REVIEW' AND EXISTS (SELECT 1 FROM jobs j WHERE j.id=w.job AND j.state='review'))
        ORDER BY h.at LIMIT 1`).all(owner,run.id).map(r=>r.id);
    await notifyIdleResults(db,config,owner,ids,check,scope,options.channel,deliver,run);
    check();
    if (!ids.length && run.reason==='empty') await reportChecks(db,run,options.channel,deliver,check);
  }
  if (nextSearch(run)>Date.now()) return;
  if (idleBusy(db,owner,'',false,Date.now())) {
    if (run.due<=Date.now() && !cards.some(r=>r.phase==='bound' || r.phase==='claim')) delay('foreground');
    return;
  }
  if ((options.memory??process.availableMemory())<1024**3) {delay('waiting',60000);return;}
  const queue=openCards(db,run);
  const waiting=queue[0]?.phase==='ready' && queue[0].retry>Date.now();
  const canFill=waiting && options.checkSuite && queue.length<3 && Object.values(quotaMessages).includes(queue[0].reason) &&
    queue.every(r=>r.phase==='ready' && r.work===r.id && JSON.parse(r.args).mode==='develop') &&
    Number.isSafeInteger(JSON.parse(run.cursor??'null')?.checksAt);
  if (waiting && !canFill) {
    if (deliver) await reportChecks(db,run,options.channel,deliver,check);
    return;
  }
  if (!queue.length || canFill) {
    let selected;
    try { selected=await refillAway(db,config,run,check,queue); }
    catch {
      // A failed optional inspection cannot postpone the actual retry.
      delay('project',canFill?Math.max(0,Math.min(300000,queue[0].retry-Date.now())):300000);
      return;
    }
    if (!selected) {
      if (selected===0 && deliver) await reportChecks(db,run,options.channel,deliver,check);
      return;
    }
    check();
    if (!await save(openCards(db,run).map(row=>roadItem(row,run)))) return;
  }
  const [first]=openCards(db,run);
  if (!first || first.phase!=='ready' || first.retry>Date.now()) return;
  const item=db.prepare("SELECT * FROM local_work WHERE id=? AND away=? AND owner=? AND phase='ready' AND delivery='idle'")
    .get(first.work,run.id,owner);
  if (!item) return;
  let requireStart=false;
  const begin=async()=>{
    if (!await save([roadItem(first,run,true)])) return false;
    requireStart=true;
    return true;
  };
  delay('');
  const current=()=>{
    check();
    if (!roadCurrent(db,config,run,first.id,requireStart)) throw Error('Roadmap changed');
  };
  try { current(); } catch { delay('board',300000);return; }
  await execute(item,current,begin);
}

export async function localTick(db,config,owner,guard,deliver,options={}) {
  localSchema(db);
  const state=()=>localState(db,owner);
  let s=state();
  const currentRun=awayRun(db,owner);
  let run=currentRun?.state==='active'?currentRun:undefined;
  if (run && !seriesCurrent(db,config,run)) {
    stopAway(db,owner,'access',run.id);
    run=undefined;
  }
  if (config.fullAccess && config.directLaunch) {
    const closing=db.prepare(`SELECT r.* FROM away_runs r WHERE r.owner=? AND r.state='stopped'
      AND r.reason IN ('owner','pause') AND r.grant_hash=? AND r.due<=? AND EXISTS
        (SELECT 1 FROM local_work w WHERE w.away=r.id AND w.owner=r.owner AND w.road<>'closed') LIMIT 1`)
      .get(owner,awayGrant(db,owner)??'',Date.now());
    if (closing) {
      try { await seriesTurn(db,config,closing,guard,null,options); }
      catch { db.prepare("UPDATE away_runs SET due=? WHERE id=? AND state='stopped'").run(Date.now()+3600000,closing.id); }
    }
  }
  if (s.state==='off' && !run) return;
  const check=project=>{
    guard(project);
    if (state().state!=='active' || !config.fullAccess) throw Error();
  };
  const stop=async()=>{
    db.prepare("UPDATE jobs SET state='stopped' WHERE state='queued' AND id IN (SELECT job FROM local_work WHERE owner=? AND away IS NULL)").run(owner);
    for (const {id} of db.prepare(`SELECT j.id FROM local_work w JOIN jobs j ON j.id=w.job
        WHERE w.owner=? AND j.state IN ('starting','running') AND w.away IS NULL`).all(owner))
      await (options.manage??unit)('stop',id);
    if (deliver && ['reports','expired'].includes(s.reason) && state().state==='paused' &&
        db.prepare("INSERT OR IGNORE INTO local_stop_notice(owner,generation) VALUES(?,?)").run(owner,s.generation).changes) {
      try {
        const receipt=confirmedReceipt(await deliver(stopText(s)));
        db.prepare("INSERT OR REPLACE INTO local_stop_delivery VALUES(?,?,'confirmed',?)").run(owner,s.generation,receipt);
      } catch {
        db.prepare("INSERT OR REPLACE INTO local_stop_delivery VALUES(?,?,'uncertain',NULL)").run(owner,s.generation);
      }
    }
  };
  if (s.state==='paused') {
    await stop();
    if (!run) return;
  }
  if (!config.fullAccess) { s=pauseLocal(db,owner); return stop(); }
  // The reminder is independent of work, reports and scheduling windows.
  // Claim before the network call. Never resend an uncertain handoff.
  if (s.state==='active' && config.directLaunch && deliver && options.channel==='telegram' && expiryWarning(s.expires)) {
    check();
    const gen=s.generation;
    if (db.prepare("INSERT OR IGNORE INTO local_reminders(owner,generation) VALUES(?,?)").run(owner,gen).changes) {
      try {
        const receipt=confirmedReceipt(await deliver(expiryWarning(s.expires)+
          '\nБез подтверждения автономная работа и инициативы остановятся. Продолжить?',
          [['Продолжить на 7 дней','lease renew '+gen,'success'],['Приостановить','lease pause '+gen,'danger']]));
        db.prepare('UPDATE local_reminders SET receipt=? WHERE owner=? AND generation=?').run(receipt,owner,gen);
        recordReport(db,owner,gen,receipt);
      } catch { /* The deadline still applies without a confirmed delivery. */ }
      s=state();
      if (s.state!=='active') return stop();
    }
  }
  // Only ordinary initiatives participate in this grant. Away runs are separate.
  const activity=options.activity===true && options.channel==='telegram';
  if (activity) {
    db.exec('CREATE TABLE IF NOT EXISTS activity_start(owner TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    db.prepare('INSERT OR IGNORE INTO activity_start VALUES(?,?)').run(owner,Date.now());
  }
  const initiativeDelivery=deliver && options.channel==='telegram' ? async (text,actions)=>{
    const current=state();
    if (current.state!=='active') throw Error();
    const deadline=new Date(current.expires).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',
      day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}).replace(',','');
    const notice=text.replace('\nПодробнее · `/atlas status ','\n`/atlas status ')+
      (activity?'\nСпросить по работе можно в ответе.':'')+
      '\nОтвет до '+deadline+' МСК → +7 д.';
    const receipt=confirmedReceipt(await deliver(notice,actions));
    recordReport(db,owner,current.generation,receipt);
    return receipt;
  } : deliver;
  const defer=(item,reason,retry=false,delay=3600000,retryAt)=>{
    const idle=item.delivery==='idle';
    const tries=item.away ? Math.min(5,item.tries) : idle && item.tries>=6 ? 0 : item.tries;
    const wait=retry && (idle || tries<2);
    // An explicit series has no weekly lease. Recheck a measured low window
    // near reset, with a bounded delay if a provider is unavailable.
    const now=Date.now();
    const interval=item.away
      ? Math.min(4*3600000,retryAt>now ? Math.max(60000,retryAt-now+1000) : tries>=2 ? 4*3600000 : delay)
      : idle && tries>=5 ? 7*86400000 : idle && tries>=2 ? Math.max(delay,86400000) : delay;
    db.prepare(`UPDATE local_work SET phase=?,job=?,tries=?,next=?,reason=?
      WHERE owner=? AND id=? AND phase=? AND job IS ? AND tries=? AND next=?`)
      .run(wait?'ready':'done',wait?null:item.job,tries+1,now+interval,reason,
        owner,item.id,item.phase,item.job,item.tries,item.next);
  };
  // Existing work is reconciled, never dispatched twice after a lost response.
  db.prepare("UPDATE local_work SET phase='done',reason='Обрыв до регистрации запуска. Требуется сверка.' WHERE owner=? AND phase='claim' AND next<=?").run(owner,Date.now());
  db.exec('SAVEPOINT local_reconcile');
  try {
    // Only the reservation transaction can prove that no worker started.
    // Reuse the same backoff as preflight. Unknown outcomes keep their job.
    const refused=db.prepare(`SELECT w.*,r.reason AS refusal,j.result AS refusalText FROM local_work w
      JOIN jobs j ON j.id=w.job AND j.owner=w.owner AND j.state='blocked'
      JOIN direct_jobs d ON d.id=j.id AND d.local_only=1
      JOIN local_refusals r ON r.job=j.id AND r.reason IN ('quota','conflict')
      WHERE w.owner=? AND w.phase='bound' AND (w.delivery='idle' OR
        (w.delivery IS NULL AND EXISTS (SELECT 1 FROM local_steps s JOIN local_plans p ON p.id=s.plan
          WHERE s.work=w.id AND p.owner=w.owner)))`).all(owner);
    for (const row of refused) {
      const measured=row.refusal==='quota' && Object.values(quotaMessages).includes(row.refusalText);
      defer(row,measured ? row.refusalText : refusalReasons[row.refusal],true,
        row.refusal==='conflict' && row.delivery!=='idle' ? 60000 : 3600000);
    }
    db.prepare(`UPDATE local_work SET phase='done' WHERE owner=? AND phase='bound'
      AND job IN (SELECT id FROM jobs WHERE state NOT IN ('draft','starting','running','queued','revising','applying'))`).run(owner);
    db.exec('RELEASE SAVEPOINT local_reconcile');
  } catch (e) {
    db.exec('ROLLBACK TO SAVEPOINT local_reconcile');
    db.exec('RELEASE SAVEPOINT local_reconcile');
    throw e;
  }
  db.prepare(`UPDATE local_work SET phase='done',reason='Потеряна регистрация запуска. Нужна сверка.'
    WHERE owner=? AND phase='bound' AND next<=? AND NOT EXISTS
    (SELECT 1 FROM jobs WHERE jobs.id=local_work.job AND jobs.state<>'draft')`).run(owner,Date.now());
  const sending=db.prepare("SELECT next FROM local_work WHERE owner=? AND delivery='sending'").get(owner);
  if (sending) {
    if (sending.next<=Date.now()) {
      db.prepare("UPDATE local_work SET delivery='uncertain' WHERE owner=? AND delivery='sending'").run(owner);
      pauseLocal(db,owner);
    }
    return;
  }
  const enabled=options.allowWork===true && config.directLaunch===true;
  const announceIdle=async()=>{
    if (!enabled || !deliver || state().state!=='active') return;
    const now=Date.now();
    const jobs=db.prepare(`SELECT j.id,j.project,j.state,j.updated,w.args,w.scope,w.delivery FROM local_work w
      JOIN jobs j ON j.id=w.job AND j.owner=w.owner
      WHERE w.owner=? AND ((w.delivery='idle' AND w.phase IN ('bound','done')
        AND (j.state='running' OR (? IS NULL AND j.state IN ('completed','review') AND j.updated BETWEEN ? AND ?)))
        OR (? IS NOT NULL AND w.delivery IS NULL AND w.phase='bound' AND j.state='running'))`)
      .all(owner,options.channel??null,now-120000,now,options.channel??null);
    for (const job of jobs) {
      // Unsolicited work reports its outcome only. Explicit plans retain live feedback.
      if (options.channel && job.delivery==='idle') continue;
      let args;
      try { args=JSON.parse(job.args); } catch { continue; }
      if (!args || !['analysis','develop'].includes(args.mode) || args.project!==job.project ||
          !config.projects[job.project] || !config.reviewedProjects.has(job.project) ||
          scope(config,job.project)!==job.scope || (job.delivery==='idle' && !idleAllowed(db,owner,args))) continue;
      try { check(job.project); } catch { continue; }
      if (!db.prepare('INSERT OR IGNORE INTO local_idle_start_notice(job) VALUES(?)').run(job.id).changes) continue;
      const message=job.state==='running'
        ? (args.mode==='analysis'?'анализ начат':'разработка начата')
        : (args.mode==='analysis'?'анализ завершён':'изменения готовы к проверке');
      const project=(job.project==='atlas'?'Atlas':job.project==='atlas-control'?'Atlas Control':job.project)
        .replace(/[^\p{L}\d .-]/gu,' ').trim().slice(0,40) || 'Проект';
      const title=`${project} · ${args.mode==='analysis'?'Идёт анализ':'Идёт разработка'}`;
      try { await deliver(options.channel ? `🔄 ${options.channel==='telegram'?`**${title}**`:title}\nРаботаю локально. Отвечать не нужно.` : `🌙 ${job.project} · ${message}`); } catch {}
    }
  };
  const execute=(item,permit,begin)=>dispatch(db,config,owner,item,options,{check:permit,defer,enabled,announceIdle,begin});
  const series=()=>seriesTurn(db,config,run,guard,deliver,options,execute);
  if (s.state!=='active') return series();
  await announceIdle();
  if (enabled || activity && deliver) {
    const ids=enabled ? collectIdle(db,config,owner,check,scope,null,activity) : [];
    await notifyIdleResults(db,config,owner,ids,check,scope,options.channel,initiativeDelivery,undefined,activity);
  }
  if (activity && deliver && !run && state().state==='active')
    await notifyHealth(db,owner,config,check,deliver);
  const final=advancePlans(db,owner);
  const rows=final?.rows ?? db.prepare(`SELECT w.*,j.ref,j.state,j.result,j.edit FROM local_work w LEFT JOIN jobs j ON w.job=j.id AND j.owner=w.owner
    WHERE w.owner=? AND phase='done' AND delivery IS NULL AND NOT EXISTS(SELECT 1 FROM local_steps WHERE work=w.id) ORDER BY w.rowid LIMIT 4`).all(owner);
  const canStart=s.expires-Date.now()>1800000 &&
    (options.memory??process.availableMemory())>=1024**3 &&
    !db.prepare("SELECT 1 FROM jobs WHERE state IN ('starting','running','queued','applying','revising')").get();
  const ready=db.prepare("SELECT 1 FROM local_work WHERE owner=? AND phase='ready' AND away IS NULL AND next<=?").get(owner,Date.now());
  const canGroup=!final && canStart && (options.allowPlan ?? options.allowWork)!==false && rows.length<4 && ready &&
    rows.every(row=>JSON.parse(row.args).snapshot && ['review','completed'].includes(row.state));
  const note=!activity && enabled && deliver && !ready ? digest(db,owner,false,(project,original)=>{
    if (!project) return !db.prepare('SELECT focus FROM idle_preferences WHERE owner=?').get(owner)?.focus;
    if (!idleAllowed(db,owner,{project,mode:'analysis'}) || (!trusted(config,project) && !config.projects[project]?.rmjProfile) ||
        scope(config,project)!==original) return false;
    try { check(project); return true; } catch { return false; }
  }) : null;
  if ((rows.length || note) && !canGroup && deliver) {
    if (rows.length) check(JSON.parse(rows[0].args).project);
    let body;
    if (final || options.channel) {
      const events=[...localEvents(rows,final?.plan),...(note?.items??[])];
      body=events.length ? formatLocal(events,{telegram:options.channel==='telegram',summary:events.length!==1,
        planSize:final?rows.length:0}) : '';
    } else {
      const report=['🌙 Атлас · локальный отчёт',...rows.map(summary),'Без слияния и публикации.'].join('\n\n');
      body=[rows.length ? report : '',note?.text].filter(Boolean).join('\n\n');
    }
    const message=[body,expiryWarning(state().expires) || (options.channel==='telegram' && 'Следующее подтверждение до '+localTime(state().expires)+' МСК.')].filter(Boolean).join('\n\n');
    const batch=JSON.stringify([...rows.map(r=>r.id),...note?.ids??[]]);
    db.exec('BEGIN IMMEDIATE');
    try {
      const changed=db.prepare("WITH busy AS MATERIALIZED (SELECT 1 FROM local_work WHERE owner=? AND delivery='sending') UPDATE local_work SET delivery='sending',next=? WHERE owner=? AND (delivery IS NULL OR delivery='recorded') AND id IN (SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT 1 FROM busy)")
        .run(owner,Date.now()+120000,owner,batch).changes;
      // A digest and a direct initiative notification compete for the same
      // claim. Roll back the batch if a single notice was claimed elsewhere.
      const notices=note?.ids.length??0;
      const claimed=notices && db.prepare(`UPDATE idle_history SET announced=-1 WHERE owner=? AND announced=0
        AND id IN (SELECT value FROM json_each(?))`).run(owner,JSON.stringify(note.ids)).changes;
      if (changed!==rows.length+notices || claimed!==notices) {
        db.exec('ROLLBACK');
        return;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    try {
      const receipt=confirmedReceipt(await deliver(message));
      confirmLocalDelivery(db,owner,batch,receipt,true);
      s=recordReport(db,owner,s.generation,receipt);
      if (final && db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_runs'").get())
        db.prepare(`UPDATE assignment_runs SET state='sent',receipt=? WHERE state='local_resumed'
          AND assignment IN (SELECT assignment FROM assignment_local_plans WHERE plan=?)
          AND NOT EXISTS (SELECT 1 FROM assignment_local_plans l JOIN local_steps s ON s.plan=l.plan
            JOIN local_work w ON w.id=s.work WHERE l.assignment=assignment_runs.assignment AND w.delivery IS NOT 'sent')`)
          .run(receipt,final.plan.id);
    } catch {
      db.prepare("UPDATE local_work SET delivery='uncertain' WHERE owner=? AND delivery='sending' AND id IN (SELECT value FROM json_each(?))").run(owner,batch);
      pauseLocal(db,owner);
      return;
    }
    if (s.state==='paused') await stop();
    return;
  }
  // During quiet hours keep a bounded backlog, without counting unsent reports.
  if (!deliver && rows.length>=4) return;
  if (run && !db.prepare("SELECT 1 FROM local_work WHERE owner=? AND phase<>'done' AND delivery IS NOT 'idle'").get(owner))
    return series();
  if (!canStart) return;
  // Deferred projects keep their queue records. Never let them block unrelated grants.
  const due=`NOT EXISTS (SELECT 1 FROM atlas_feed f WHERE f.owner=w.owner AND w.delivery='idle'
    AND f.project=CASE WHEN json_valid(w.args) THEN json_extract(w.args,'$.project') END
    AND (f.choice='mute' OR (f.choice='later' AND f.until_ms>?)))`;
  const at=Date.now();
  const item=db.prepare(`SELECT * FROM local_work w WHERE owner=? AND phase='ready' AND away IS NULL AND next<=? AND ${due}
    ORDER BY CASE WHEN delivery='idle' THEN 1 ELSE 0 END,rowid LIMIT 1`).get(owner,at,at);
  if (!item) {
    if (!run && enabled && !db.prepare(`SELECT 1 FROM local_work w WHERE owner=? AND phase!='done' AND NOT (delivery IS 'idle' AND phase='ready' AND (next>? OR NOT ${due}))`).get(owner,at,at)) {
      const id=await discover(db,config,owner,check,scope,options);
      if (id) await notifyIdleResults(db,config,owner,[id],check,scope,options.channel,initiativeDelivery,undefined,activity);
    }
    return;
  }
  return execute(item,check);
}

// A suite with no edit target uses the same guarded hostTests path as an
// owner check. It cannot reserve a model, draft a patch or move a Git ref.
async function checkOnly(db,settings,item,args,checkSuite,check) {
  const {project,files:tests,snapshot:revision}=args;
  const expected={branch:settings.trustedBranch,revision};
  const guard=()=>{
    check();
    if (idleBusy(db,item.owner,item.id,false,Date.now()) ||
        !db.prepare("SELECT 1 FROM local_work WHERE id=? AND owner=? AND phase='claim' AND job IS NULL")
          .get(item.id,item.owner)) throw Error('Check withdrawn');
  };
  let passed=null, skipped=null, issue=null;
  try {
    guard();
    const result=await checkSuite(guard,{project,settings,tests,expected});
    guard();
    if (result.ran===false && result.reason==='busy_or_revoked') {
      // Only a refusal before acquiring the host slot proves there was no run.
      db.prepare("UPDATE local_work SET phase='ready',next=?,reason=? WHERE id=? AND phase='claim'")
        .run(Date.now()+60000,'Жду свободного исполнителя.',item.id);
      return;
    }
    if (result.ran===true && result.revision===revision) {
      if (result.passed===true && Number.isSafeInteger(result.passedCount) && result.passedCount>0) {
        passed=result.passedCount;
        if (Number.isSafeInteger(result.skippedCount) && result.skippedCount>0) skipped=result.skippedCount;
      } else if (result.passed===false && checkIssue(result.reason)) issue=result.reason;
    }
  } catch { /* An interrupted check has no proof. Never retry an unknown result. */ }
  db.prepare(`UPDATE local_work SET phase='done',reason=?,road=json_set(road,'$.passed',?,'$.skipped',?,'$.issue',?)
    WHERE id=? AND owner=? AND phase='claim' AND job IS NULL AND delivery='idle'`)
    .run(passed?'':checkIssue(issue)??'Проверку подтвердить не удалось.',passed,skipped,issue,item.id,item.owner);
}

async function dispatch(db,config,owner,item,options,{check,defer,enabled,announceIdle,begin}) {
  const {snapshot,card,cardTitle,ideasOnly,...args}=JSON.parse(item.args);
  const recent=args.mode==='analysis' && !item.away;
  const p=args.project;
  const idle=item.delivery==='idle';
  if (!idle && (options.allowPlan ?? options.allowWork)===false) return;
  const occupied=()=>db.prepare("SELECT 1 FROM local_work WHERE owner=? AND phase!='done' AND id<>? AND (delivery IS NOT 'idle' OR phase IN ('bound','claim'))").get(owner,item.id);
  const held=()=>idle && !item.away && !!db.prepare(`SELECT 1 FROM atlas_feed WHERE owner=? AND project=?
    AND (choice='mute' OR (choice='later' AND until_ms>?))`).get(owner,p,Date.now());
  const allowed=()=>enabled && idleAllowed(db,owner,args) && trusted(config,p) && scope(config,p)===item.scope;
  if (idle && (!enabled || idleBusy(db,owner,item.id,recent,Date.now()))) return;
  if (idle && !allowed()) {
    db.prepare("UPDATE local_work SET phase='done',reason='Изменились настройки или доступ.' WHERE id=? AND phase='ready' AND delivery='idle'").run(item.id);
    collectIdle(db,config,owner,check,scope,item.away??null);
    return;
  }
  const valid=()=>{
    if (idle && (!allowed() || occupied())) throw Error();
    check(p);
    if (!config.reviewedProjects.has(p) || scope(config,p)!==item.scope) throw Error();
  };
  if (scope(config,p)!==item.scope || !config.reviewedProjects.has(p)) return defer(item,'Изменились условия проекта.');
  valid();
  if (idle && card) {
    const selected=await (options.selectCard??initiativeCard)(config);
    if (held() || idleBusy(db,owner,item.id,recent,Date.now())) return;
    if (selected?.project!==p || selected.id!==card || selected.title!==cardTitle ||
        (selected.paths?.length && ![...args.files,...args.tests??[]].some(f=>selected.paths.includes(f))))
      return defer(item,'RMJ больше не подтверждает выбор карточки.');
    valid();
  }
  const suite=!!(idle && item.away && args.mode==='diagnostic' && args.key==='checks');
  let probe;
  let expectedRevision=snapshot;
  try {
    // A reviewer can take the files after discovery or analysis. Keep a
    // pending follow-up in its normal retry window without a quota probe.
    if (idle && !suite && !ideasOnly && awaitingReview(db,owner,args,snapshot))
      return defer(item,refusalReasons.pending,!item.away);
    if (suite) {
      if (!snapshot || !Array.isArray(args.files) || args.files.length!==1 || !validTest(args.files[0]) ||
          !options.checkSuite || !awayAllowed(db,owner,item)) throw Error();
      const base=await readSnapshot('inspection',[config.projects[p].root,[]]);
      if (base.branch!==config.projects[p].trustedBranch) throw Error();
      probe={ready:true,revision:base.revision};
    } else probe=await (options.probe??preflight)(db,config,args,valid,options.budget,snapshot,owner,idle?item.id:undefined);
  }
  catch { return defer(item,'Не удалось проверить материалы проекта.',idle); }
  if (idle && (held() || idleBusy(db,owner,item.id,recent,Date.now()) || !allowed() ||
      (item.away ? !awayAllowed(db,owner,item) : localState(db,owner).state!=='active'))) return;
  valid();
  if (!idle && !probe.ready && probe.reason==='conflict' && item.job==null && item.tries===0 &&
      !db.prepare('SELECT 1 FROM local_steps WHERE work=?').get(item.id) &&
      args.mode==='develop' && args.agent==='auto' && Array.isArray(args.files) && args.files.length===1 &&
      Array.isArray(args.tests) && args.tests.length===1 &&
      (args.create===undefined || Array.isArray(args.create) && args.create.length===0) &&
      (args.context===undefined || Array.isArray(args.context) && args.context.length===0) &&
      typeof snapshot==='string' && typeof probe.revision==='string' &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(snapshot) &&
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(probe.revision) &&
      snapshot.length===probe.revision.length && snapshot!==probe.revision) {
    const revision=probe.revision;
    try {
      const settings=config.projects[p];
      const base=readBase(settings.root,[]);
      if (base.branch!==settings.trustedBranch || base.revision!==revision) throw Error();
      gitFor(settings.root)('merge-base','--is-ancestor',snapshot,revision);
      valid();
      probe=await (options.probe??preflight)(db,config,args,valid,options.budget,revision,owner);
      valid();
      if (!probe.ready || probe.warnings?.length || probe.revision!==revision) throw Error();
      const current=readBase(settings.root,[]);
      if (current.branch!==settings.trustedBranch || current.revision!==revision) throw Error();
      expectedRevision=revision;
    } catch { return defer(item,'Ветка изменилась. Нужна свежая проверка.'); }
  }
  if (!probe.ready) {
    const reason=probe.reason==='quota' ? quotaCause(probe.unavailable) : probe.reason;
    if (reason==='unverified') {
      if (idle) return defer(item,quotaMessages.unverified,true,item.tries?3600000:300000);
      const unknown=probe.unavailable.find(u=>['unverified','stale'].includes(u.reason));
      const who=unknown.agent==='glm'?'GLM':unknown.agent==='terra'?'Codex':'модели';
      const role=unknown.role==='reviewer'?'ревьюера':'исполнителя';
      const next=item.tries>=2?'Шаг не запущен. Повторов больше нет.':
        item.tries?'Следующая проверка через час.':'Следующая проверка через 5 минут.';
      return defer(item,'Не удалось получить лимиты '+role+' '+who+'. '+next,true,item.tries?3600000:300000);
    }
    if (item.away && probe.reason==='conflict' &&
        !db.prepare("SELECT 1 FROM jobs WHERE state IN ('starting','running','applying','verify')").get())
      return defer(item,'Есть пересечение с предложением на проверке. Перейду к следующей задаче.');
    const transientConflict=probe.reason==='conflict' && snapshot &&
      db.prepare(`SELECT 1 FROM local_steps s JOIN local_plans p ON p.id=s.plan
        WHERE s.work=? AND p.owner=?`).get(item.id,owner) &&
      db.prepare("SELECT 1 FROM jobs WHERE project=? AND state IN ('starting','running','applying','verify')").get(p);
    if (transientConflict) return defer(item,item.tries<2
      ? 'Шаг отложен из-за временного конфликта. Повторная проверка через минуту.'
      : 'Шаг отложен: временный конфликт сохраняется после повторных проверок.',true,60000);
    return defer(item,refusalReasons[reason]??'Предварительная проверка отклонила запуск.', ['quota','busy'].includes(probe.reason) || idle && probe.reason==='conflict',3600000,reason==='quota_reserve'?probe.retryAt:undefined);
  }
  if (expectedRevision && probe.revision!==expectedRevision) {
    if (!item.away) return defer(item,'Ветка изменилась. Нужен свежий план.');
    db.exec('BEGIN IMMEDIATE');
    try {
      releaseUnstarted(db,owner,item.id);
      defer(item,'Версия изменилась. Перепроверю очередь.');
      db.exec('COMMIT');
    } catch (e) {db.exec('ROLLBACK');throw e;}
    return;
  }
  if (probe.warnings?.length) return defer(item,'Нужна сверка зависимостей тестов.');
  // Claim the exact preflight snapshot before advancing its roadmap card.
  // A concurrent deferral must win over an older successful probe.
  if (!db.prepare("UPDATE local_work SET phase='claim',next=?,reason='' WHERE id=? AND phase='ready' AND tries=? AND next=?").run(Date.now()+120000,item.id,item.tries,item.next).changes) return;
  try {
    if (item.away) {
      if (!await begin()) {
        // Only this boundary proves that launch has not been called.
        db.prepare("UPDATE local_work SET phase='ready',next=?,reason=? WHERE id=? AND phase='claim' AND job IS NULL")
          .run(item.next,item.reason,item.id);
        return;
      }
      valid();
    }
    if (suite) return await checkOnly(db,config.projects[p],item,JSON.parse(item.args),options.checkSuite,valid);
    await launch(db,config,owner,args,valid,options.manage??((op,id,guard)=>unit(op,id,guard,true)),options.budget,undefined,item.id,expectedRevision,{agent:probe.agent,reviewer:idle?probe.reviewer:undefined});
    if (!item.away && (idle || options.channel)) await announceIdle();
  } finally {
    db.prepare("UPDATE local_work SET phase='done',reason='Задание не создано. Проверь существующую работу.' WHERE id=? AND phase='claim'").run(item.id);
  }
}
