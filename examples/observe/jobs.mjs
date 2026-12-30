import { setTimeout as delay } from 'node:timers/promises';
import { linkLaunch, linkFollowup, launchFingerprint } from './assignment.mjs';
import { dependencyWarnings } from './checks.mjs';
import { forgetLocal } from './worktree.mjs';
import { awayGrant } from './local-lease.mjs';
import { selectAgent } from './select-agent.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir, uptime } from 'node:os';
import { join } from 'node:path';
export { context } from './analysis-context.mjs';
import { unit } from './units.mjs';
import { observeLimits, quotaCause, quotaMessages, workerReserve } from './limits.mjs';
import { parseEdits } from './edits.mjs';
import { renderDiff, sensitive, validPath, unchangedInputs } from './checkout.mjs';
import { readAnalysis, readEditBase, reviewActions, reviewCommand } from './review.mjs';
import { deepseekModels } from './dsh.mjs';
import { deepseekKey } from './deepseek.mjs';
import { elapsed, usageSchema, formatReport, usageReport } from './accounting.mjs';
import { eventSchema, eventCommand, jobLabel, jobLine, needsReview } from './events.mjs';
import { capacityReason, reserve, reserveOrQueue } from './parallel.mjs';

export const models = { terra: 'gpt-6.1-terra', glm: 'glm-5.3-flash', ...deepseekModels };
// Review-only identities must never become launch, handoff or merge targets.
export const reviewModels = { ...models, astra:'gpt-6.3-astra' };
const other = agent => agent === 'terra' ? 'glm' : 'terra';
const modeOf = edit => edit?.tests ? 'develop' : edit ? 'edit' : 'analysis';
const ttl = 600_000;
const scopeOf = (config, project) => createHash('sha256').update(JSON.stringify([config.workspace,project])).digest('hex');
const random = bytes => randomBytes(bytes).toString('hex');
const terminal = ['limit', 'failed', 'stopped', 'interrupted', 'blocked'];
const pending = ['starting', 'running'];
const clean = text => typeof text === 'string' && !/[\p{Cc}\p{Cf}]/u.test(text.replaceAll('\n', ''));
export function openJobs(dir = join(homedir(), '.local/state/rmj-atlas')) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'jobs.sqlite'), { timeout: 2000 });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY, ref TEXT UNIQUE, owner TEXT, project TEXT, agent TEXT, task TEXT, files TEXT,
    revision TEXT, parent TEXT, created INTEGER, updated INTEGER, state TEXT, nonce TEXT UNIQUE,
    result TEXT DEFAULT '', checkpoint TEXT DEFAULT '', edit TEXT);
    CREATE TABLE IF NOT EXISTS direct_jobs(id TEXT PRIMARY KEY, merge_allowed INTEGER DEFAULT 0, fingerprint TEXT);
    CREATE TRIGGER IF NOT EXISTS remove_direct AFTER DELETE ON jobs BEGIN DELETE FROM direct_jobs WHERE id=old.id; END;
    CREATE TABLE IF NOT EXISTS local_refusals(job TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS launch_failures(owner TEXT, code TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS restricted_owners(owner TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS owner_access(owner TEXT,project TEXT,root TEXT,mode TEXT,PRIMARY KEY(owner,project));
    CREATE TABLE IF NOT EXISTS host_pilot(owner TEXT PRIMARY KEY,instance TEXT,boot TEXT,issued INTEGER,expires INTEGER,deadline REAL,token TEXT);
    CREATE TABLE IF NOT EXISTS host_operation(slot INTEGER PRIMARY KEY,owner TEXT,id TEXT,action TEXT,pid INTEGER,started TEXT,boot TEXT);
    CREATE TABLE IF NOT EXISTS host_audit(owner TEXT,at INTEGER,action TEXT,outcome TEXT);
    CREATE TABLE IF NOT EXISTS atlas_stop(id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS atlas_break(id INTEGER PRIMARY KEY, until_ms INTEGER);
    CREATE TABLE IF NOT EXISTS atlas_batches(project TEXT PRIMARY KEY, owner TEXT, scope TEXT, ids TEXT, state TEXT, expires INTEGER);
    DROP INDEX IF EXISTS one_active;
    CREATE UNIQUE INDEX IF NOT EXISTS one_transfer ON jobs(parent) WHERE state <> 'draft';`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name='edit'").get()) db.exec('ALTER TABLE jobs ADD COLUMN edit TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('direct_jobs') WHERE name='local_only'").get()) db.exec('ALTER TABLE direct_jobs ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('direct_jobs') WHERE name='scope'").get()) db.exec('ALTER TABLE direct_jobs ADD COLUMN scope TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('host_pilot') WHERE name='scope'").get()) db.exec('ALTER TABLE host_pilot ADD COLUMN scope TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS revisions(child TEXT PRIMARY KEY, source TEXT, feedback TEXT);
    CREATE INDEX IF NOT EXISTS revision_source ON revisions(source);
    CREATE TRIGGER IF NOT EXISTS finish_revision AFTER UPDATE OF state ON jobs
      WHEN old.state IN ('starting','running') AND new.state NOT IN ('starting','running') BEGIN
      UPDATE jobs SET state=CASE WHEN new.state='review' THEN 'superseded' ELSE 'review' END,
        updated=new.updated,nonce=NULL
        WHERE id=(SELECT source FROM revisions WHERE child=new.id) AND state='revising';
    END;
    CREATE TRIGGER IF NOT EXISTS remove_revision AFTER DELETE ON jobs BEGIN
      DELETE FROM revisions WHERE child=old.id OR source=old.id;
    END;`);
  usageSchema(db);
  eventSchema(db);
  return db;
}

export const getJob = (db, owner, ref) => db.prepare('SELECT * FROM jobs WHERE owner=? AND ref=?').get(owner, ref);

function reject(code) { throw Object.assign(Error(code),{code}); }

async function inspect(config, args, parent, snapshot) {
  const { project, agent, task, files = [], mode = 'analysis', create = [], tests, page, context: sources = [] } = args;
  if (!Object.hasOwn(config.projects, project) || !Object.hasOwn(models, agent) ||
      ![project, agent, task].every(clean) || !task.trim() || task.length > 1000 ||
      !['edit','analysis','develop'].includes(mode) || !Array.isArray(create) || (mode === 'analysis' && create.length) ||
      (mode === 'develop' ? !Array.isArray(tests) : tests !== undefined) ||
      !Array.isArray(sources) || (mode !== 'develop' && sources.length) || !Array.isArray(files) || files.length > 4) reject('ATLAS_ARGUMENTS');
  if (sensitive.test(task)) reject('ATLAS_TASK_SENSITIVE');
  if (page !== undefined && (mode !== 'develop' || !validPath(page) || !page.endsWith('.html') ||
      ![...files, ...create, ...sources].includes(page))) throw Error();
  if (Object.hasOwn(deepseekModels, agent) && config.allowDsh !== true) throw Error();
  const settings = config.projects[project];
  const previous = parent?.edit ? { ...JSON.parse(parent.edit), revision: parent.revision } : undefined;
  const reviewer = tests ? other(agent) : undefined;
  let base=snapshot;
  if (mode === 'analysis') base=await readAnalysis(settings.root,files,parent?.revision,task);
  else if (!base) {
    try { base=await readEditBase(settings,files,create,previous,tests,sources); }
    catch { reject('ATLAS_EDIT_SCOPE'); }
  }
  const {revision,branch,truncated}=base;
  const edit = mode !== 'analysis' ? JSON.stringify({ root: settings.root, branch, create, tests, reviewer, context: sources,
    page, resume: previous?.candidate ?? previous?.resume }) : null;
  return {project,agent,task,files,mode,create,tests,page,sources,reviewer,revision,branch,truncated,edit};
}

export async function preflight(db,config,args,guard,budget=quota,localSnapshot=undefined,localOwner=undefined,idleId=undefined,observe=observeLimits) {
  guard();
  if (config.directLaunch!==true || !['terra','glm','auto'].includes(args.agent) || args.ref!==undefined)
    return {ready:false,reason:'subscription_required'};
  if (db.prepare('SELECT 1 FROM atlas_stop').get()) return {ready:false,reason:'stopped'};
  if (args.mode && args.mode!=='analysis' && config.projects[args.project]?.rmjProfile)
    return {ready:false,reason:'rmj_assignment_required'};
  const available = new Map(), reasons=new Map();
  let retryAt;
  const check = async agent => {
    if (!available.has(agent)) {
      if (budget===quota) {
        const status=await subscriptionStatus(agent,observe);
        available.set(agent,status.ready);
        if (!status.ready) reasons.set(agent,status.reason);
        // A reset is a hint for the next probe, never permission to launch.
        if (idleId && status.reason==='quota_reserve') {
          for (const w of status.windows) {
            const at=Date.parse(w.resetsAt);
            if (w.remainingPercent<=workerReserve && at>Date.now() && (!retryAt || at<retryAt)) retryAt=at;
          }
        }
      } else available.set(agent,await budget(agent));
    }
    guard();
    return available.get(agent)===true;
  };
  const selected = await selectAgent(args,guard,check);
  const {project,agent,task,files,edit,revision,truncated,reviewer} = await inspect(config,selected);
  guard();
  const unavailable=[];
  const names=[agent,reviewer].filter(Boolean);
  await Promise.all(names.map(check));
  for (const name of names) {
    if (!available.get(name)) unavailable.push({agent:name,model:models[name],role:name===agent?'worker':'reviewer',...(reasons.has(name)?{reason:reasons.get(name)}:{})});
  }
  // Only scheduler-owned auto development may use a second Codex model when
  // GLM cannot report usage. A known low reserve is not a failed probe.
  const missing=unavailable[0];
  const fallback=idleId && selected.mode==='develop' && args.agent==='auto' && agent==='terra' &&
    unavailable.length===1 && missing.agent==='glm' && missing.role==='reviewer' &&
    ['unverified','stale'].includes(missing.reason) && localSnapshot===revision &&
    db.prepare("SELECT 1 FROM local_work WHERE id=? AND owner=? AND phase='ready' AND delivery='idle'").get(idleId,localOwner);
  if (fallback) unavailable.pop();
  const enough=unavailable.length===0;
  const reason = enough ? capacityReason(db,{project,task,files:JSON.stringify(files),edit,revision,...(localSnapshot===revision ? {owner:localOwner} : {})},config.projects,Boolean(revision && localSnapshot===revision)) : 'quota';
  const warnings = args.tests ? dependencyWarnings(config.projects[project].root,revision,args.tests,config.projects[project].testProfile) : [];
  return {ready:!reason,reason,warnings,unavailable,...(!enough && retryAt?{retryAt}:{}),canQueue:reason==='busy' && !edit,agent,model:models[agent],reviewer:fallback?'astra':reviewer,revision,truncated};
}

export async function draft(db, config, owner, args, parent = null, guard = () => {}) {
  const details=await inspect(config,args,parent);
  guard();
  if (parent) {
    const source=getJob(db,owner,parent.ref);
    if (source?.id!==parent.id || source.state!==parent.state || source.edit!==parent.edit ||
        db.prepare("SELECT 1 FROM jobs WHERE parent=? AND state<>'draft'").get(parent.id)) throw Error();
  }
  return insertDraft(db,owner,details,parent);
}

function insertDraft(db,owner,details,parent) {
  const {project,agent,task,files,mode,create,tests,page,sources,reviewer,revision,branch,truncated,edit} = details;
  const now = Date.now();
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  const protections = [], params=[now-ttl,now-7*86400000];
  const local=new Set(db.prepare('PRAGMA table_info(local_work)').all().map(row=>row.name));
  if (['assignment_jobs','assignment_progress'].every(name => tables.has(name)))
    protections.push("NOT EXISTS (SELECT 1 FROM assignment_jobs j JOIN assignment_progress a ON a.id=j.assignment WHERE j.job=jobs.id AND a.state='open')");
  if (local.has('job') && ['assignment_local_plans','assignment_progress','local_plans','local_steps'].every(name=>tables.has(name)))
    protections.push("NOT EXISTS (SELECT 1 FROM assignment_local_plans l JOIN assignment_progress a ON a.id=l.assignment JOIN local_plans p ON p.id=l.plan JOIN local_steps s ON s.plan=p.id JOIN local_work w ON w.id=s.work WHERE a.state='open' AND w.job=jobs.id)");
  // A worker can finish just before downtime. Keep its proof until RMJ
  // has the result, including a stop waiting for its last journal write.
  if (tables.has('away_runs') && ['job','away','analysis_id','road'].every(name=>local.has(name))) {
    const owners=db.prepare('SELECT owner FROM host_pilot').all();
    const grants=Object.fromEntries(owners.map(({owner})=>[owner,awayGrant(db,owner)]));
    protections.push(`NOT EXISTS (SELECT 1 FROM local_work w
      JOIN local_work a ON a.id=coalesce(w.analysis_id,w.id) AND a.owner=w.owner AND a.away=w.away
      JOIN away_runs r ON r.id=w.away AND r.owner=w.owner AND r.scope=w.scope
      WHERE w.job=jobs.id AND w.owner=jobs.owner AND r.project=jobs.project AND a.road<>'closed'
        AND jobs.state IN ('completed','failed','blocked') AND w.phase IN ('bound','done')
        AND (r.state='active' OR (r.state='stopped' AND r.reason IN ('owner','pause')))
        AND r.grant_hash=(SELECT value FROM json_each(?) WHERE key=w.owner))`);
    params.push(JSON.stringify(grants));
  }
  db.prepare(`DELETE FROM jobs WHERE ((state='draft' AND created<?) OR (state NOT IN ('starting','running','review','revising','applying','verify') AND updated<?)) ${protections.map(p => 'AND ' + p).join(' ')}`)
    .run(...params);
  db.exec('DELETE FROM local_refusals WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id=local_refusals.job)');
  if (db.prepare("SELECT count(*) AS n FROM jobs WHERE state='draft' AND owner=?").get(owner).n >= 10) throw Error();
  const id = random(16);
  const ref = id.slice(0, 10);
  const checkpoint = (parent?.result || parent?.checkpoint || '').slice(-1000);
  if (sensitive.test(checkpoint)) throw Error();
  db.prepare(`INSERT INTO jobs(id,ref,owner,project,agent,task,files,revision,parent,created,updated,state,checkpoint,edit)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'draft',?,?)`)
    .run(id, ref, owner, project, agent, task, JSON.stringify(files), revision, parent?.id ?? null, now, now, checkpoint, edit);
  return { ref, project, agent, model: models[agent], task, files, mode, create, context: sources, tests, page, reviewer: reviewModels[reviewer],
    revision, branch, truncated, state: 'draft', preview: '/atlas show ' + ref };
}

// Only launch work created by this invocation. Existing drafts still require their own confirmation.
export async function launch(db, config, owner, args, guard, manage, budget, progress, localId, expectedRevision, localChoice) {
  guard();
  if (config.directLaunch !== true || args.ref !== undefined || !['terra', 'glm', 'auto'].includes(args.agent))
    throw Error();
  const project = config.projects[args.project];
  if (args.mode && args.mode !== 'analysis' && project && Object.hasOwn(project, 'rmjProfile'))
    throw Error('Use the RMJ assignment');
  const auto=args.agent==='auto';
  const fingerprint = launchFingerprint(args);
  // A local preflight already selected the worker. Keep the original
  // fingerprint and recheck its subscription at the actual launch below.
  if (localChoice!==undefined && (!localId || !localChoice || typeof localChoice!=='object')) throw Error();
  args = auto && args.mode==='analysis' && ['terra','glm'].includes(localChoice?.agent)
    ? {...args,agent:localChoice.agent} : await selectAgent(args, guard, budget ?? quota);
  guard();
  // A new local snapshot may legitimately select the same paths and task
  // immediately after a completed check. Active and unresolved work still wins.
  const snapshot=localId && expectedRevision || null;
  const previous = db.prepare(`SELECT ref,state FROM direct_jobs JOIN jobs USING(id) WHERE owner=? AND fingerprint=?
      AND (state IN ('queued','starting','running','review','applying','verify') OR
        (created>? AND state<>'blocked' AND (? IS NULL OR revision IS NULL OR revision=?)))
      ORDER BY created DESC LIMIT 1`);
  // Recheck inside the transaction in case another caller won while reading Git.
  const lookup=()=>previous.get(owner,fingerprint,Date.now()-ttl,snapshot,snapshot);
  const details = lookup() ? null : await inspect(config,args);
  guard();
  let ref;
  db.exec('BEGIN IMMEDIATE');
  try {
    const prior = lookup();
    if (prior) {
      if (!linkLaunch(db,progress,prior.ref)) { db.exec('COMMIT'); return {replayed:true,next:'discoverAssignments'}; }
      db.exec('COMMIT');
      return {...prior, message:'Задание уже зарегистрировано. Повторного запуска нет.'};
    }
    if (!details) throw Error('Concurrent job changed');
    if (localChoice?.reviewer==='astra') {
      if (!localId || !auto || !expectedRevision || progress || details.mode!=='develop' || details.agent!=='terra' ||
          !db.prepare("SELECT 1 FROM local_work WHERE id=? AND owner=? AND phase='claim' AND delivery='idle'").get(localId,owner))
        throw Error('Review fallback is local to an idle initiative');
      details.reviewer='astra';
      details.edit=JSON.stringify({...JSON.parse(details.edit),reviewer:details.reviewer});
    }
    const job = insertDraft(db,owner,details);
    if (expectedRevision && job.revision!==expectedRevision) throw Error('Changed HEAD');
    ref = job.ref;
    if (!linkLaunch(db,progress,ref)) { db.exec('ROLLBACK'); return {replayed:true,next:'discoverAssignments'}; }
    if (localId && !db.prepare("UPDATE local_work SET job=?,phase='bound' WHERE id=? AND owner=? AND phase='claim'")
      .run(getJob(db,owner,ref).id,localId,owner).changes) throw Error();
    const merge = !localId && !config.assignmentKey && args.mode==='develop' && project.trustedMerge===true && project.trustedBranch===job.branch;
    db.prepare('INSERT INTO direct_jobs(id,merge_allowed,fingerprint,scope,local_only) VALUES(?,?,?,?,?)')
      .run(getJob(db,owner,ref).id,Number(merge),fingerprint,scopeOf(config,project),Number(!!localId));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  return startDirect(db,config,owner,ref,guard,manage,budget);
}

async function startDirect(db,config,owner,ref,guard,manage,budget) {
  const nonce = random(6);
  db.prepare("UPDATE jobs SET nonce=? WHERE owner=? AND ref=? AND state='draft'").run(nonce, owner, ref);
  let message;
  try { message = await command(db, config, owner, 'run ' + nonce, guard, manage, budget, true); }
  finally {
    db.prepare("UPDATE jobs SET state='blocked',nonce=NULL,result=? WHERE owner=? AND ref=? AND state='draft'").run(message || 'Запуск прерван до резервирования.',owner,ref);
  }
  return { ref, state: getJob(db, owner, ref).state, message };
}

export const subscriptionAccount = agent => agent === 'astra' ? 'terra' : agent;
export async function quota(agent) {
  agent = subscriptionAccount(agent);
  if (Object.hasOwn(deepseekModels, agent)) {
    try { return Boolean(deepseekKey()); } catch { return false; }
  }
  if (!['terra','glm'].includes(agent)) return false;
  return (await subscriptionStatus(agent)).ready;
}

export async function subscriptionStatus(agent,observe=observeLimits) {
  if (!['terra','glm'].includes(agent)) throw Error('Subscription required');
  const model=models[agent], terra=agent==='terra';
  if (!terra && !existsSync(new URL('./glm.mjs', import.meta.url)))
    return {agent,model,ready:false,reason:'adapter_missing'};
  let q;
  try { [q]=await observe([terra?'codex':'z.ai'],{liveCodex:true,liveGlm:true}); }
  catch { return {agent,model,ready:false,reason:'unverified'}; }
  if (q?.state!=='observed' || q.source!==(terra?'codex':'glm-agent') || !Array.isArray(q.windows) ||
      !q.windows.length || !q.windows.every(w=>Number.isFinite(w?.remainingPercent) && w.remainingPercent>=0 && w.remainingPercent<=100))
    return {agent,model,ready:false,reason:q?.state==='stale'?'stale':'unverified'};
  const ready=q.windows.every(w=>w.remainingPercent>workerReserve);
  return {agent,model,ready,reason:ready?undefined:'quota_reserve',measuredAt:q.measuredAt,windows:q.windows};
}

// Coalesce only aliases within this reservation. A new stage always takes a fresh reading.
export async function launchAvailability(agents, observe=observeLimits) {
  const accounts=[...new Set(agents.map(subscriptionAccount))];
  const checks=await Promise.all(accounts.map(agent=>subscriptionStatus(agent,observe)));
  return checks.length && checks.every(item=>item.ready) ? {ready:true} : {ready:false,reason:quotaCause(checks)};
}

function savedState(job) {
  return job.state==='draft' && Date.now()-job.created>=Math.min(ttl,uptime()*1000) ? 'expired' : job.state;
}

export const jobPageSize=10;
export const reviewOrder="CASE state WHEN 'verify' THEN 0 ELSE 1 END,created DESC,rowid DESC";
export const listCommand=/^list( review)?(?: ([1-9]\d{0,8}))?$/;
const listDate=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow'});

// A history read must not probe services, reconcile jobs, preview edits or mark notices seen.
// The totals and the page share a snapshot. Previewing a diff changes updated, never created.
export function jobList(db,owner,request,controls) {
  const match=listCommand.exec(request);
  if (!match) return 'Укажите номер страницы, например /atlas list 2 или /atlas list review 2.';
  const review=!!match[1], page=Number(match[2]??1), size=jobPageSize;
  const order=review ? reviewOrder : 'created DESC,rowid DESC';
  const rows=db.prepare(`WITH totals AS (
      SELECT count(*) AS total,count(*) FILTER (WHERE ${needsReview}) AS attention FROM jobs WHERE owner=:owner
    ), slice AS (
      SELECT rowid,ref,state,project,agent,created FROM jobs WHERE owner=:owner ${review?'AND '+needsReview:''}
      ORDER BY ${order} LIMIT :size OFFSET :skip
    ) SELECT * FROM totals LEFT JOIN slice ON true ORDER BY ${order}`).all({owner,size,skip:(page-1)*size});
  const {attention,total}=rows[0], count=review?attention:total;
  const pages=Math.max(1,Math.ceil(count/size));
  const links=[], actions=[];
  const base=review?'list review':'list';
  function link(label,args) {
    actions.push([label,args]);
    links.push(label+' · /atlas '+args);
  }
  if (page>pages) link('Последняя страница',base+' '+pages);
  else {
    if (page>1) link('Назад',base+' '+(page-1));
    if (page<pages) link('Далее',base+' '+(page+1));
  }
  if (review) link('Все задания','list');
  else if (attention) link('На проверку · '+attention,'list review');
  if (actions.length) controls?.(actions);
  const title=review?'🔎 На проверку':'📋 История заданий';
  const lines=page>pages ? ['Такой страницы нет.'] : !count ?
    [review?'Сейчас ничего не ждёт проверки.':'📋 Нет заданий.'] :
    rows.map(row=>{
      const project=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(row.project??'') && !sensitive.test(row.project) ? row.project : '[скрыто]';
      const agent=Object.hasOwn(models,row.agent)?row.agent:'';
      const date=Number.isFinite(row.created) && Math.abs(row.created)<=8.64e15?listDate.format(row.created):'';
      return jobLine({ref:row.ref,state:savedState(row)},' · '+[project,agent,date].filter(Boolean).join(' · ')+'\n');
    });
  const heading=count ? title+' · '+count+(pages>1 && page<=pages?'\nСтраница '+page+' из '+pages:'') : '';
  return [heading,...lines,links.join('\n')].filter(Boolean).join('\n\n');
}

export async function status(db, job, manage = unit, fullAccess=false) {
  let state = savedState(job);
  if (pending.includes(state)) {
    const actual = (await manage('status', job.id)).state;
    const current = getJob(db, job.owner, job.ref);
    if (!pending.includes(current.state)) return status(db, current, manage, fullAccess);
    if (['running','paused'].includes(actual)) state = actual;
    else if (['absent','ended'].includes(actual) && Date.now() - current.updated > 30000) {
      db.prepare("UPDATE jobs SET state='interrupted',updated=? WHERE id=? AND state=? AND updated=?")
        .run(Date.now(), job.id, current.state, current.updated);
      return status(db, getJob(db, job.owner, job.ref), manage, fullAccess);
    } else state = 'unknown';
    job = current;
  }
  const edit = job.edit && JSON.parse(job.edit);
  return { ref: job.ref, project: job.project, model: models[job.agent], state, mode: modeOf(edit),
    ...(edit?.tests ? { reviewer: reviewModels[edit.reviewer], tests: edit.tests, commit: edit.commit } : {}),
    ...(state==='failed' && edit?.reviewErrors?.length ? savedStatus(db,job,edit) : {}),
    ...(state === 'queued' ? {expiresAt:new Date(job.created+ttl).toISOString()} : {}),
    ...(!fullAccess && state === 'review' && edit?.screens ? { screen: '/atlas screen ' + job.ref } : {}),
    ...(!fullAccess && state === 'review' ? { preview: '/atlas diff ' + job.ref } : {}),
    updatedAt: new Date(job.updated).toISOString(), result: job.result };
}

// Poll the local row for completion. A systemd probe is only needed periodically
// for a frozen or missing process, and before returning an active status.
export async function waitForJob(db,owner,ref,guard,signal,fullAccess,manage=unit,sleep=delay) {
  const until=Date.now()+55000;
  let probe=0;
  for (;;) {
    guard();
    const job=getJob(db,owner,ref);
    if (!job) throw Error();
    const stop=db.prepare('SELECT 1 FROM atlas_stop').get();
    if (!pending.includes(job.state) || Date.now()>=probe || Date.now()>=until || stop) {
      const result=await status(db,job,manage,fullAccess);
      guard();
      if (stop || Date.now()>=until || !['starting','running','queued','applying','revising'].includes(result.state))
        return result.state === 'verify' ? {...result,next:'inspect'} : result;
      probe=Date.now()+10000;
    }
    await sleep(2500,undefined,{signal});
  }
}

// A small backward wall-clock correction can put a just-created draft
// in the future. Wait once for actual time to catch up, outside SQLite.
// Never change creation time, round up the claim time or extend a nonce.
// WSL corrections can exceed two seconds. Only defer drafts and queued
// work here. Access grants have their own, stricter validity checks.
const clockTolerance = 2500;
async function awaitDraftTime(db, job, now, guard) {
  const skew = job.created - now;
  if (db.isTransaction) throw Error('Draft time unavailable');
  if (skew > clockTolerance) throw Error('Draft time is in the future');
  await delay(skew + 1);
  guard();
  if (Date.now() < job.created || !db.prepare(
      "SELECT 1 FROM jobs WHERE id=? AND owner=? AND nonce IS ? AND created=? AND state='draft'"
      ).get(job.id,job.owner,job.nonce,job.created)) throw Error('Draft changed or clock did not recover');
}

export async function command(db, config, owner, args, guard, manage = unit, budget = quota, direct = false, controls) {
  const [action, key, target, ...extra] = args.trim().split(/\s+/);
  if (action === 'start' && !extra.length) {
    const { startAssignment } = await import('./rmj.mjs');
    return startAssignment(db, config, key, target, guard);
  }
  if (!action || action === 'list') {
    guard?.();
    const list=jobList(db,owner,args.trim().replace(/\s+/gu,' ') || 'list',action?controls:undefined);
    if (action || config.fullAccess) return list;
    return [list, 'Команды для задания · вместо ID подставь его номер',
      '/atlas show ID · /atlas brief ID · /atlas usage ID · /atlas screen ID',
      '/atlas pause ID · /atlas resume ID · /atlas stop ID',
      '/atlas handoff ID terra|glm|dsh|dsh-pro · /atlas diff ID · /atlas discard ID',
      '/atlas events · /atlas profile'].join('\n');
  }
  if (!target && ['events','ack','watch'].includes(action)) {
    guard();
    return eventCommand(db,owner,action,key);
  }
  if (action === 'profile' && !target) {
    if (!key) return 'Локальная копия USER, SOUL, IDENTITY и MEMORY без истории каналов. JSON без шифрования, только для владельца. Создать · /atlas profile export';
    if (key !== 'export' || !config.profileWorkspace) throw Error();
    const { exportProfile } = await import('./profile.mjs');
    guard();
    const dir = join(homedir(),'.local/state/rmj-atlas/profiles');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const file = join(dir,random(12)+'.json');
    const { digest } = exportProfile(config.profileWorkspace,file);
    return 'Локальная копия · '+file+'\nSHA-256 · '+digest;
  }
  if (action === 'usage' && !target) {
    const id = key ? getJob(db, owner, key)?.id : null;
    if (key && !id) throw Error();
    return (id ? elapsed(db,owner,id) : '') + 'За 7 дней · время вызовов · не счёт провайдера\n' + formatReport(usageReport(db, owner, id));
  }
  if (!key || extra.length || (target && action !== 'handoff')) throw Error();
  if (action === 'journal' || action === 'record') {
    const { journalCommand } = await import('./journal-gate.mjs');
    return journalCommand(config, owner, action, key, guard);
  }
  const job = ['run','more','apply','merge'].includes(action) ? db.prepare('SELECT * FROM jobs WHERE owner=? AND nonce=?').get(owner, key) : getJob(db, owner, key);
  if (!job || !Object.hasOwn(config.projects, job.project)) throw Error();
  if (job.edit && Object.hasOwn(config.projects[job.project], 'rmjProfile') &&
      ['run', 'more', 'apply', 'merge', 'resume', 'handoff'].includes(action)) throw Error('Use the RMJ assignment');
  if (['diff','more','apply','merge','discard'].includes(action)) return reviewCommand(db, config.projects[job.project], job, action, guard, controls);
  const { id, ref, agent, project, task } = job;
  const files = JSON.parse(job.files);
  const edit = job.edit && JSON.parse(job.edit);
  if (action === 'brief') {
    const current = await status(db, job, manage, config.fullAccess);
    const latest = getJob(db,owner,ref);
    const successor = db.prepare("SELECT ref FROM jobs WHERE parent=? AND owner=? AND state<>'draft'").get(id,owner);
    const info = latest.edit && JSON.parse(latest.edit);
    return [jobLabel(current.state) + ' · ' + current.state, project + ' · ' + ref, 'Цель · ' + JSON.stringify(task),
      info && 'Основа · ' + info.branch + ' · ' + job.revision,
      info?.tests && 'Worktree · временный на время разработки, повторное применение только после проверки',
      info && 'Цели · ' + [...files, ...info.create].join(', '),
      info?.tests && 'Критерии · ' + info.tests.join(', ') + ' · независимое ревью ' + reviewModels[info.reviewer],
      info?.tests && ('Риск · после изменения основы нужны повторные проверки.' + (config.fullAccess?'':' Слияние решает владелец.')),
      (info?.candidate || info?.resume) && 'Промежуточные правки сохранены для передачи, запись не разрешена.',
      !config.fullAccess && info?.page && 'Визуальная проверка владельцем · ' + info.page,
      info?.commit && 'Локальный коммит · ' + info.commit,
      current.result && 'Результат · ' + JSON.stringify(current.result.slice(-750)),
      successor ? 'Передано · /atlas brief ' + successor.ref : current.preview || (terminal.includes(current.state) ? 'Следующий шаг · /atlas handoff ' + ref + ' ' + other(agent) :
        ['verify','applying'].includes(current.state) ? 'Проверь Git до любых повторов.' : 'Статус · /atlas status ' + ref)
    ].filter(Boolean).join('\n');
  }
  if (action === 'refresh') {
    if (job.state !== 'review' || !edit?.tests || !edit.answer || edit.reviewer==='astra') throw Error();
    const settings = config.projects[project];
    const base = await readEditBase(settings, files, edit.create, undefined, edit.tests, edit.context);
    const paths = [...files, ...edit.create, ...edit.tests, ...(edit.context ?? [])];
    if (!unchangedInputs(settings.root, { ...edit, revision:job.revision }, base, paths))
      return 'Ветка или материалы изменились либо версия уже актуальна. Для новых исходников подготовь новое задание.';
    const next = { root:settings.root, branch:base.branch, create:edit.create, tests:edit.tests,
      context:base.context, reviewer:edit.reviewer, page:edit.page, recheck:edit.answer };
    guard();
    const now = Date.now();
    if (!db.prepare(`UPDATE jobs SET state='draft',revision=?,edit=?,nonce=NULL,result='',created=?,updated=?
      WHERE id=? AND state='review' AND edit=?`).run(base.revision, JSON.stringify(next), now, now, id, job.edit).changes) throw Error();
    const warning=forgetLocal(settings.root,id,edit);
    return warning+await command(db, config, owner, 'show ' + ref, guard, manage, budget);
  }
  if (action === 'handoff') {
    if (db.prepare("SELECT 1 FROM jobs WHERE parent=? AND state<>'draft'").get(id) ||
        !terminal.includes(job.state) || target === agent || !Object.hasOwn(models, target) ||
        !['absent','ended'].includes((await manage('status', id)).state)) throw Error();
    guard();
    const next = await draft(db, config, owner, { project, task, files, agent: target,
      mode: modeOf(edit), create: edit?.create, tests: edit?.tests, context: edit?.context, page: edit?.page }, job, guard);
    return command(db, config, owner, 'show ' + next.ref, guard, manage, budget);
  }
  if (action === 'show' || action === 'run') {
    const paid = !edit?.recheck && Object.hasOwn(deepseekModels, agent);
    if (paid && config.allowDsh !== true) throw Error();
    const seen = Date.now();
    if (job.state==='draft' && seen < job.created) await awaitDraftTime(db,job,seen,guard);
    const age = Date.now() - job.created;
    if (job.state !== 'draft' || age < 0 || age >= Math.min(ttl, uptime() * 1000)) throw Error();
    if (action === 'show') {
      const nonce = random(6);
      guard();
      db.prepare("UPDATE jobs SET nonce=? WHERE id=? AND state='draft'").run(nonce, id);
      return [ref + ' · ' + project + ' · ' + models[agent],
        ...(paid ? ['DSH · Платный API DeepSeek, оплата за токены. Подтверждение разрешает расходы только по этому заданию.'] : []),
        ...(edit?.tests ? [config.fullAccess?'Разработка в отдельном worktree с тестами и ревью.':'Разработка в отдельном worktree до 30 мин. Локальный коммит только после просмотра и /atlas merge.',
          (edit.recheck ? 'Повторная проверка прежних правок на новой версии. Только тесты и ревью ' : 'Обе модели получат задание, файлы и тесты. Ревью изменений выполнит ') + reviewModels[edit.reviewer] + '.',
          ...(edit.recheck ? [] : ['До 4 обращений исполнителя (поиск, чтение, правка и одно исправление), до 2 прогонов тестов и одно ревью.']),
          ...(edit.page ? ['Снимки HTML без JavaScript · ' + edit.page + ' · 1280×800 и 390×844'] : []),
          ...(edit.context ?? []).map(f => 'Только чтение ' + f),
          ...edit.tests.map(f => 'Запустить без сети ' + f)] : [
          edit ? 'Подготовка правок до 30 мин. Запись только после отдельного просмотра и подтверждения.' : 'Анализ до 30 мин, без изменений проекта.',
          ...(!edit && !paid && files.length ? ['До трёх вызовов подписки с поиском и чтением только перечисленных файлов.'] : []),
          'Исполнителю уйдут задание и перечисленные материалы.']),
        'Задание ' + JSON.stringify(task), ...(edit ? [edit.branch, job.revision, ...files.map(f => 'Изменить ' + f),
          ...edit.create.map(f => 'Создать ' + f)] : files.length ? [job.revision, ...files] : []),
        ...(edit?.resume ? ['Передать последнюю проверенную по формату версию правок из предыдущей попытки.'] : []),
        ...(job.parent ? ['Контекст предыдущего запуска ' + JSON.stringify(job.checkpoint)] : []),
        'Подтвердить до ' + new Date(job.created + ttl).toISOString(), '/atlas run ' + nonce].join('\n');
    }
    for (const active of db.prepare("SELECT * FROM jobs WHERE state IN ('starting','running')").all())
      await status(db, active, manage);
    const required=[!edit?.recheck && agent,edit?.tests && edit.reviewer].filter(Boolean);
    const check=budget===quota && !paid
      ? await launchAvailability(required)
      : {ready:(edit?.recheck || await budget(agent)) && (!edit?.tests || await budget(edit.reviewer))};
    if (!check.ready) {
      const refusal=quotaMessages[check.reason]??quotaMessages.quota;
      guard();
      db.exec('BEGIN IMMEDIATE');
      try {
        if (direct && !edit && !paid && config.fullAccess && !config.assignmentKey &&
            db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_runs'").get() &&
            db.prepare(`UPDATE jobs SET state='queued',nonce=NULL,updated=? WHERE id=? AND owner=? AND ref=? AND nonce=? AND state='draft'
              AND EXISTS (SELECT 1 FROM assignment_jobs j JOIN assignment_progress a ON a.id=j.assignment
                JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding JOIN direct_jobs d ON d.id=j.job
                WHERE j.job=jobs.id AND d.local_only=0 AND a.owner=jobs.owner AND a.state='open' AND r.state='active')`)
              .run(Date.now(),id,owner,ref,key).changes) {
          db.exec('COMMIT');
          return ref+' · Ожидание резерва подписки до '+new Date(job.created+ttl).toISOString();
        }
        if (!db.prepare("UPDATE jobs SET state='blocked',nonce=NULL,result=?,updated=? WHERE id=? AND owner=? AND ref=? AND nonce=? AND state='draft'")
          .run(refusal, Date.now(), id, owner, ref, key).changes) throw Error();
        if (direct) db.prepare("INSERT INTO local_refusals(job,reason) SELECT id,'quota' FROM direct_jobs WHERE id=? AND local_only=1").run(id);
        // Another assignment can attach to this draft while the quota probe awaits.
        if (direct && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignment_launches'").get())
          db.prepare(`DELETE FROM assignment_launches WHERE ref=? AND assignment IN (
            SELECT a.id FROM assignment_progress a JOIN assignment_jobs j ON j.assignment=a.id
            WHERE a.owner=? AND j.job=? AND j.ref=?)`).run(ref,owner,id,ref);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      if (paid) return 'DSH или подписка для ревью недоступны. Запуска не было.';
      const message=check.reason ? refusal : 'Не подтверждён остаток выше резерва '+workerReserve+'%.';
      return message+' Запуска не было. ' + (edit?.tests
        ? (edit.reviewer==='astra' ? 'Обе модели используют одну подписку.' : 'Для разработки нужны обе подписки.')
        : '/atlas handoff ' + ref + ' ' + other(agent));
    }
    const validate = () => edit ? readEditBase(config.projects[project], files, edit.create, { ...edit, revision: job.revision })
      : readAnalysis(config.projects[project].root, files, job.revision, task);
    await validate();
    guard();
    let now = Date.now();
    if (now < job.created) {
      if (seen < job.created) throw Error('Draft time unavailable');
      await awaitDraftTime(db,job,now,guard);
      await validate();
      guard();
      now = Date.now();
    }
    const claim = direct ? reserveOrQueue : reserve;
    const outcome = claim(db, job, key, now, Math.min(ttl, uptime()*1000), config.projects);
    if (outcome === 'conflict' && direct) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const changed = db.prepare(`UPDATE jobs SET state='blocked',nonce=NULL,result='Пересечение с другой задачей.',updated=?
          WHERE id=? AND owner=? AND ref=? AND nonce=? AND state='draft'
          AND EXISTS (SELECT 1 FROM direct_jobs WHERE direct_jobs.id=jobs.id AND local_only=1)`)
          .run(Date.now(),id,owner,ref,key).changes;
        if (changed) db.prepare("INSERT INTO local_refusals(job,reason) VALUES(?,'conflict')").run(id);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    if (outcome === 'deferred') return 'Фоновый запуск отложен.';
    if (outcome === 'queued') return ref + ' · В очереди до ' + new Date(job.created+ttl).toISOString();
    if (outcome !== true && outcome !== 'starting')
      return 'Запуск отклонён. Проверь срок, текущий лимит исполнителей в /atlas policy и пересечения с активными или ожидающими проверки файлами.';
    const result = await manage('start', id, guard);
    const current = getJob(db, owner, ref).state;
    const label = pending.includes(current) ? (result.state === 'running' ? 'служба запущена' : 'старт не подтверждён') : current;
    return [ref, models[agent], label, '/atlas status ' + ref].join(' · ');
  }
  if (action === 'status') {
    const s = await status(db, job, manage, config.fullAccess);
    if (s.state==='review' && job.edit) controls?.(reviewActions(ref));
    const when=value=>new Date(value).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})+' МСК';
    return [jobLabel(s.state)+' · '+s.state, project+' · '+ref+' · '+s.model,
      s.reviewer && 'Ревью · '+s.reviewer,'Обновлено '+when(s.updatedAt),
      s.expiresAt && 'В очереди до '+when(s.expiresAt),
      s.result && '\n'+s.result.slice(-2600)+'\n',
      s.state==='review' && edit?.localCommit && 'Локальный коммит · '+edit.localCommit.slice(0,10)+' · Ветка не изменена.',
      s.commit && 'Коммит · '+s.commit,
      s.screen,s.preview,'Подробнее · /atlas brief '+ref].filter(Boolean).join('\n');
  }
  if (action==='stop' && job.state==='queued') {
    guard();
    if (!db.prepare("UPDATE jobs SET state='stopped',updated=? WHERE id=? AND state='queued'").run(Date.now(),id).changes) throw Error();
    return ref+' · stopped';
  }
  if (!pending.includes(job.state) || !['pause','resume','stop'].includes(action) ||
      (job.state === 'starting' && action !== 'stop')) throw Error();
  // Local autonomy pauses by stopping at the queue boundary, never by freezing a DB writer.
  if (action!=='stop' && db.prepare('SELECT local_only FROM direct_jobs WHERE id=?').get(id)?.local_only)
    return 'Для локальной автономности используй остановку очереди, а не заморозку исполнителя.';
  if (action === 'resume' && ((!edit?.recheck && !await budget(agent)) || (edit?.tests && !await budget(edit.reviewer)))) return 'Возобновление отклонено по лимиту. Перед передачей останови задание через /atlas stop ' + ref;
  guard();
  const actual = (await manage(action, id, guard)).state;
  const state = action === 'stop' && actual === 'ended' ? 'stopped' : actual;
  // Freezing can suspend a writer inside SQLite. Read pause state from systemd without writing.
  if (state === 'stopped')
    db.prepare("UPDATE jobs SET state='stopped',updated=? WHERE id=? AND state IN ('running','starting')").run(Date.now(), id);
  const current = getJob(db, owner, ref).state;
  return ref + ' · ' + (pending.includes(current) ? state : current);
}

// A queued item is still the owner's original request. Never refresh its expiry or retry an uncertain start.
export async function resumeQueued(db,config,owner,guard,manage=unit,budget=quota) {
  if (!config.directLaunch) return;
  const jobs = db.prepare(`SELECT j.*,d.scope FROM jobs j JOIN direct_jobs d USING(id)
    WHERE owner=? AND state='queued' AND d.local_only=0 ORDER BY created,j.rowid`).all(owner);
  for (const job of jobs) {
  const block = result => db.prepare("UPDATE jobs SET state='blocked',result=?,updated=? WHERE id=? AND state='queued'")
    .run(result,Date.now(),job.id);
  const settings = config.projects[job.project];
  if (!settings || job.edit || !['terra','glm'].includes(job.agent) ||
      scopeOf(config,settings)!==job.scope) return block('Изменились права или проект.');
  guard(job.project);
  const lifetime = () => Math.min(ttl,uptime()*1000);
  const seen=Date.now();
  if (seen<job.created && job.created-seen<=clockTolerance) continue;
  if (seen-job.created >= lifetime() || seen<job.created) return block('Истёк срок ожидания.');
  const reason = capacityReason(db,job,config.projects);
  if (reason==='busy') return;
  if (reason==='conflict') return block('Пересечение с другой задачей.');
  const available = await budget(job.agent);
  guard(job.project);
  if (available !== true) continue;
  try { await readAnalysis(settings.root,JSON.parse(job.files),job.revision,job.task); }
  catch { return block('Изменилась ревизия или недоступны файлы.'); }
  guard(job.project);
  const now=Date.now();
  if (now<job.created && job.created-now<=clockTolerance) continue;
  const state = reserveOrQueue(db,job,null,now,lifetime(),config.projects);
  if (state==='starting') await manage('start',job.id,()=>guard(job.project));
  else if (state!=='queued') block('Истёк срок или пересекаются файлы.');
  return;
  }
}

function savedStatus(db,job,edit) {
  const {owner,project}=job;
  const successor = db.prepare("SELECT ref,state FROM jobs WHERE parent=? AND owner=? AND project=? AND state<>'draft'").get(job.id,owner,project);
  const available = !!(edit?.candidate || edit?.answer || edit?.resume);
  const recheck = available && !successor && !job.parent && edit.tests?.length>0 &&
    !db.prepare('SELECT 1 FROM revisions WHERE source=?').get(job.id) &&
    ['failed','blocked','limit','interrupted'].includes(job.state) && !(job.result??'').startsWith('Ревью отклонило') &&
    ['terra','glm'].includes(job.agent) && !!db.prepare('SELECT 1 FROM direct_jobs WHERE id=?').get(job.id);
  return {available,successor,recheck};
}

// Recover only the channel owner's task and its lineage. Never include a nonce, raw model output or filesystem root.
export function recoverJob(db,config,owner,{project,ref}) {
  const job = getJob(db,owner,ref);
  if (!job || job.project!==project || !Object.hasOwn(config.projects,project)) throw Error();
  const edit = job.edit && JSON.parse(job.edit);
  if (edit && config.projects[project].root!==edit.root) throw Error();
  const revision = db.prepare('SELECT source,feedback FROM revisions WHERE child=?').get(job.id);
  const parent = db.prepare('SELECT ref FROM jobs WHERE id=? AND owner=? AND project=?').get(revision?.source ?? job.parent,owner,project);
  const replacement = db.prepare(`SELECT ref,state FROM revisions JOIN jobs ON child=jobs.id
    WHERE source=? AND owner=? AND project=? ORDER BY jobs.rowid DESC LIMIT 1`).get(job.id,owner,project);
  const calls = db.prepare('SELECT role,model,result,duration FROM calls WHERE job=? AND owner=? ORDER BY id DESC LIMIT 10').all(job.id,owner);
  const {available,successor,recheck}=savedStatus(db,job,edit);
  return {ref,project,task:job.task,state:job.state,agent:job.agent,revision:job.revision,mode:modeOf(edit),
    files:JSON.parse(job.files),create:edit?.create,context:edit?.context,tests:edit?.tests,reviewer:edit?.reviewer,
    parent:parent?.ref,feedback:revision?.feedback,replacement,successor,calls,available,recheck,commit:edit?.commit,reviewErrors:edit?.reviewErrors,
    warnings:edit?.tests ? dependencyWarnings(edit.root,job.revision,edit.tests,config.projects[project].testProfile) : [],
    next:['superseded','revising'].includes(job.state) ? 'inspect_replacement' : successor ? 'inspect_successor' : job.state==='review' ? 'owner_review' :
      ['starting','running','queued','applying','verify','interrupted'].includes(job.state) ? 'verify_status' :
      recheck && edit.reviewErrors?.length && !replacement ? 'recheck' : available ? 'inspect_candidate' : 'status'};
}

// Recheck the stored proposal against precisely the original inputs. No caller-supplied patch or model.
export async function savedWork(db,config,owner,{project,ref,action,offset=0,feedback},guard,manage=unit,budget=quota,key) {
  guard();
  const job = getJob(db,owner,ref);
  const settings = config.projects[project];
  if (!job || job.project!==project || !config.directLaunch || !settings || !job.edit ||
      !(['failed','blocked','interrupted','limit','review'].includes(job.state) ||
        (action==='candidate' && ['revising','superseded'].includes(job.state))) ||
      !Number.isSafeInteger(offset) || offset<0) throw Error();
  const edit = JSON.parse(job.edit), files = JSON.parse(job.files);
  const answer = edit.candidate ?? edit.answer ?? edit.resume;
  if (!answer) return {available:false,reason:'no_saved_patch'};
  const base = await readEditBase(settings,files,edit.create,{...edit,revision:job.revision});
  guard();
  const {changes} = parseEdits(answer,base.originals);
  if (action==='candidate') {
    const diff = renderDiff(base.originals,changes);
    if (sensitive.test(diff)) throw Error();
    return {ref,state:job.state,revision:job.revision,diff:diff.slice(offset,offset+5000),
      nextOffset:offset+5000<diff.length ? offset+5000 : null};
  }
  // The saved patch was parsed against this exact snapshot. Dispatch checks it
  // again after the quota probe, outside the write transaction.
  const details=await inspect(config,{project,task:job.task,agent:job.agent,mode:'develop',files,
    create:edit.create,tests:edit.tests,context:edit.context,page:edit.page},job,base);
  const prepareChild=()=>{
    const current=getJob(db,owner,ref);
    if (current.state!==job.state || current.edit!==job.edit || current.revision!==job.revision) throw Error();
    const next=insertDraft(db,owner,details,job);
    linkFollowup(db,owner,key,job.id,next.ref);
    return next;
  };
  if (action==='revise') {
    if (!clean(feedback) || !feedback.trim() || feedback.length>1000 || sensitive.test(feedback) ||
        !['failed','review','limit','blocked'].includes(job.state) || !edit.tests?.length ||
        !['terra','glm'].includes(job.agent) || edit.reviewer!==other(job.agent) ||
        !db.prepare('SELECT 1 FROM direct_jobs WHERE id=?').get(job.id)) throw Error();
    if (!['absent','ended'].includes((await manage('status',job.id)).state)) throw Error();
    guard();
    let next;
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior=db.prepare(`SELECT ref,state FROM jobs LEFT JOIN revisions ON jobs.id=child
        WHERE owner=? AND project=? AND (source=? OR parent=?)
        AND (state IN ('draft','starting','running','review','merged','applying','verify') OR (feedback=? AND created>?))
        ORDER BY jobs.rowid DESC LIMIT 1`).get(owner,project,job.id,job.id,feedback,Date.now()-ttl);
      if (prior) { db.exec('COMMIT'); return {...prior,duplicate:true}; }
      next=prepareChild();
      const child=getJob(db,owner,next.ref);
      const data={...JSON.parse(child.edit),resume:answer,feedback};
      db.prepare('UPDATE jobs SET parent=NULL,edit=? WHERE id=?').run(JSON.stringify(data),child.id);
      db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(child.id,job.id,feedback);
      // A replacement of a manual proposal never inherits a later permission upgrade.
      const {merge_allowed:permitted,local_only}=db.prepare('SELECT merge_allowed,local_only FROM direct_jobs WHERE id=?').get(job.id);
      const merge=!local_only && !config.assignmentKey && (permitted || (config.fullAccess===true && edit.reviewErrors?.length>0)) && settings.trustedMerge===true && settings.trustedBranch===next.branch;
      db.prepare('UPDATE direct_jobs SET merge_allowed=0 WHERE id=?').run(job.id);
      db.prepare('INSERT INTO direct_jobs(id,merge_allowed,scope,local_only) VALUES(?,?,?,?)').run(child.id,Number(merge),scopeOf(config,settings),local_only);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return startDirect(db,config,owner,next.ref,guard,manage,budget);
  }
  if (action!=='recheck' || (job.result??'').startsWith('Ревью отклонило') || job.parent || job.state==='review' || !edit.tests?.length ||
      !['terra','glm'].includes(job.agent) || edit.reviewer!==other(job.agent) ||
      !db.prepare('SELECT 1 FROM direct_jobs WHERE id=?').get(job.id)) throw Error();
  if (!['absent','ended'].includes((await manage('status',job.id)).state)) throw Error();
  guard();
  let next;
  db.exec('BEGIN IMMEDIATE');
  try {
    const prior = db.prepare('SELECT ref,state FROM jobs WHERE parent=?').get(job.id);
    if (prior) { db.exec('COMMIT'); return {...prior,duplicate:true}; }
    if (!savedStatus(db,job,edit).recheck) throw Error();
    next=prepareChild();
    const child = getJob(db,owner,next.ref);
    const data = JSON.parse(child.edit);
    delete data.resume;
    db.prepare('UPDATE jobs SET edit=? WHERE id=?').run(JSON.stringify({...data,recheck:answer,candidate:answer}),child.id);
    db.prepare('INSERT INTO direct_jobs(id,merge_allowed,scope,local_only) SELECT ?,0,?,local_only FROM direct_jobs WHERE id=?').run(child.id,scopeOf(config,settings),job.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return startDirect(db,config,owner,next.ref,guard,manage,budget);
}
