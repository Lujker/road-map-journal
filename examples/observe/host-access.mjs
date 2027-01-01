import { stopAway } from './local-lease.mjs';
import {approved,revokeOwner,digest,testSnapshot,startHostTest,startBrowserCheck,startFileCheck} from './assignment.mjs';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { statfsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { homedir, uptime, loadavg, availableParallelism, release } from 'node:os';
import { discoverProjects, sourceProject } from './projects.mjs';
import { adapterDoctor, adapterStatus, installedIsolation } from './host-adapters.mjs';
import { readBase, sensitive } from './checkout.mjs';
import { developInWorktree } from './worktree.mjs';
import { checkResults, validTest, dependencyWarnings } from './checks.mjs';
import { openJobs } from './jobs.mjs';
import { ownerKey } from './rmj.mjs';

import { browserInstalled } from './browser-runtime.mjs';
import { createTurnBrowser } from './browser.mjs';
import { renderPage } from './visual.mjs';
import { fileActions, exchange } from './host-files.mjs';
import { serviceActions, serviceAction } from './host-services.mjs';
import { runTerminal } from './host-terminal.mjs';

const run = promisify(execFile);
// OpenClaw loads an ephemeral copy. Bind only a verified capture to the configured installation.
function installation(dir) {
  if (!dir.startsWith(join(homedir(),'.openclaw/tmp/plugin-captures')+'/')) return dir;
  try {
    const cfg=JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8'));
    const matches=cfg.plugins.load.paths.filter(path=>isAbsolute(path) && path.endsWith('/'+dir.split('/').at(-1)+'/index.mjs'));
    if (matches.length!==1) return dir;
    const root=dirname(matches[0]);
    const {atlasSources}=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
    if (!atlasSources['index.mjs'] || !atlasSources['host-access.mjs']) return dir;
    for (const [file,hash] of Object.entries(atlasSources)) {
      if (!/^[a-z][a-z0-9-]*\.mjs$/.test(file)) return dir;
      for (const base of [root,dir])
        if (createHash('sha256').update(readFileSync(join(base,file))).digest('hex')!==hash) return dir;
    }
    return root;
  } catch { return dir; }
}
const instance=installation(import.meta.dirname);
export const localPath=join(instance,'local.json');
const boot = () => readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const blocked = db => !!db.prepare('SELECT 1 FROM atlas_stop').get();
function log(db,owner,action,outcome) {
  db.prepare('INSERT INTO host_audit(owner,at,action,outcome) VALUES(?,?,?,?)').run(owner,Date.now(),action,outcome);
  db.exec('DELETE FROM host_audit WHERE rowid IN (SELECT rowid FROM host_audit ORDER BY rowid DESC LIMIT -1 OFFSET 200)');
}

export function pilotOwner(cfg,channel='telegram') {
  if (!['telegram','vk'].includes(channel) || cfg?.channels?.[channel]?.enabled===false) return null;
  if (cfg?.tools?.elevated?.enabled===true) return null;
  const owners=(cfg.commands?.ownerAllowFrom??[]).filter(s=>typeof s==='string' && s.startsWith(channel+':') && /^\d+$/.test(s.slice(channel.length+1)))
    .map(s=>ownerKey(cfg,channel,s)).filter(Boolean);
  return owners.length===1?owners[0]:null;
}

function configuredOwner(cfg,owner) {
  return !!owner && ['telegram','vk'].some(channel=>pilotOwner(cfg,channel)===owner);
}

function projectScope({project,settings}) {
  if (typeof project!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(project) ||
      settings?.allowDevelop!==true || settings.allowEdits!==true || 'rmjProfile' in settings ||
      typeof settings.root!=='string') throw Error('Unsupported project');
  return createHash('sha256').update(JSON.stringify([project,settings.root])).digest('hex');
}

// Existing scopes are fixed JSON snapshots. Only an explicit local enrollment
// writes an owner-v1 scope, which snapshot-only readers reject.
const projectGrant='atlas-projects-v1', pendingGrant='atlas-pending-v1';
export function activateProjects(db,owner,config,cfg,confirm) {
  if (config.directLaunch!==true || !configuredOwner(cfg,owner) || cfg.tools?.elevated?.enabled!==false ||
      process.platform!=='linux' || process.getuid()===0 || process.geteuid()===0) throw Error();
  db.exec('BEGIN IMMEDIATE');
  try {
    confirm?.();
    // Repeating the current mode must not detach the owner's running work.
    if (!lease(db,owner)?.projects) {
      const now=Date.now();
      const result=db.prepare(`UPDATE host_pilot SET boot=?,token=?,issued=?
        WHERE owner=? AND instance=? AND boot=? AND issued<=? AND NOT EXISTS(SELECT 1 FROM atlas_stop)`)
        .run(projectGrant,randomUUID(),now,owner,instance,pendingGrant,now);
      if (!result.changes) throw Error();
      revokeOwner(db,owner);
      db.prepare('DELETE FROM restricted_owners WHERE owner=?').run(owner);
      log(db,owner,'projects','activated');
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
export function restricted(db,owner) {
  return !!db.prepare('SELECT 1 FROM restricted_owners WHERE owner=?').get(owner);
}
function cancelPendingMerges(db,owner) {
  db.prepare('UPDATE direct_jobs SET merge_allowed=0 WHERE id IN (SELECT id FROM jobs WHERE owner=?)').run(owner);
}
export function useTrusted(db,owner,restrict=false) {
  stopAway(db,owner,'access');
  revokeOwner(db,owner);
  cancelPendingMerges(db,owner);
  db.prepare("DELETE FROM owner_access WHERE owner=? AND mode='full'").run(owner);
  if (restrict) db.prepare('INSERT OR IGNORE INTO restricted_owners VALUES(?)').run(owner);
  else db.prepare('DELETE FROM restricted_owners WHERE owner=?').run(owner);
  const changed=db.prepare('UPDATE host_pilot SET boot=?,token=?,issued=? WHERE owner=? AND instance=? AND boot=?')
    .run(pendingGrant,randomUUID(),Date.now(),owner,instance,projectGrant);
  if (changed.changes) log(db,owner,'projects','suspended');
  // A later downgrade also cancels a waiting activation of a prepared grant.
  else if (!db.prepare('UPDATE host_pilot SET token=? WHERE owner=? AND instance=? AND boot=?')
      .run(randomUUID(),owner,instance,pendingGrant).changes &&
      db.prepare('SELECT 1 FROM host_pilot WHERE owner=? AND instance=?').get(owner,instance))
    revokePilot(db,owner);
}

const globalScope=config=>'owner-v1:'+JSON.stringify([config.workspace,config.projectDirectory??null]);
function eligibleProjects(config,full=false) {
  const entries=Object.entries(config.projects);
  return (full?entries.map(([name,p])=>[name,sourceProject(p)]):entries).filter(([,p])=>p?.allowDevelop===true && p.allowEdits===true && !('rmjProfile' in p));
}

function grantProjects(db,owner,config,pending,global=false) {
  if (!owner || blocked(db) || process.platform!=='linux' || process.getuid()===0 ||
      process.geteuid()===0 || config.directLaunch!==true) throw Error();
  const projects=eligibleProjects(config).map(([project,settings])=>projectScope({project,settings}));
  if (!global && !projects.length) throw Error();
  db.exec('BEGIN IMMEDIATE');
  try {
    stopAway(db,owner,'access');
    if (global && !pending) db.prepare('DELETE FROM restricted_owners WHERE owner=?').run(owner);
    if (global) {
      db.prepare("DELETE FROM owner_access WHERE owner=? AND mode='full'").run(owner);
      cancelPendingMerges(db,owner);
    }
    db.prepare('INSERT OR REPLACE INTO host_pilot(owner,instance,boot,issued,token,scope) VALUES(?,?,?,?,?,?)')
      .run(owner,instance,pending?pendingGrant:projectGrant,Date.now(),randomUUID(),global?globalScope(config):JSON.stringify(projects));
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  log(db,owner,'projects',pending?'prepared':'granted');
}

// The model has no grant operation. Only the local CLI calls this function.
export function grantPilot(db,owner,minutes,request,capability='pilot') {
  if (!owner || !Number.isInteger(minutes) || minutes<1 || minutes>30 || blocked(db) ||
      process.platform!=='linux' || process.getuid()===0) throw Error('Pilot unavailable');
  if (!['pilot','terminal','preview'].includes(capability) || (capability!=='pilot' && !request)) throw Error('Project required');
  const scope=request?(capability==='pilot'?'':capability+':')+projectScope(request):null;
  const now=Date.now(), duration=minutes*60000;
  db.prepare('INSERT OR REPLACE INTO host_pilot(owner,instance,boot,issued,expires,deadline,token,scope) VALUES(?,?,?,?,?,?,?,?)')
    .run(owner,instance,boot(),now,now+duration,uptime()*1000+duration,randomUUID(),scope);
  log(db,owner,'pilot','granted');
}

export function revokePilot(db,owner) {
  stopAway(db,owner,'access');
  revokeOwner(db,owner);
  if (globalAccess(db,owner)) cancelPendingMerges(db,owner);
  db.prepare('DELETE FROM host_pilot WHERE owner=?').run(owner);
  log(db,owner,'pilot','revoked');
}

// A newly issued grant can land just ahead of wall time after
// a clock correction. Never use it early, renew it or trust a replacement.
// Callers run all normal permission checks after this bounded wait.
export function grantClockWait(db,owner,signal) {
  const grant=db.prepare(`SELECT boot,issued,token,scope,expires,deadline FROM host_pilot
    WHERE owner=? AND instance=? AND issued>?`)
    .get(owner,instance,Date.now());
  if (!grant || (grant.boot!==projectGrant && grant.boot!==pendingGrant && grant.boot!==boot())) return null;
  return verifyGrantTime(db,owner,signal,grant);
}

function verifyGrantTime(db,owner,signal,grant) {
  const confirm=()=>{
    if (signal?.aborted || blocked(db) || Date.now()<grant.issued || !db.prepare(
      'SELECT 1 FROM host_pilot WHERE owner=? AND instance=? AND boot=? AND issued=? AND token IS ? AND scope IS ? AND expires IS ? AND deadline IS ?'
    ).get(owner,instance,grant.boot,grant.issued,grant.token,grant.scope,grant.expires,grant.deadline)) throw Error('Grant or clock changed');
  };
  const wait=grant.issued-Date.now();
  if (wait<=0) { confirm(); return null; }
  if (wait>2000 || db.isTransaction || blocked(db)) throw Error('Grant time unavailable');
  return delay(wait+1,undefined,{signal}).then(()=>{ confirm(); return confirm; });
}

// A worker can finish after a correction or a permission change. Never disclose
// its snapshot under a replacement grant. The caller also rechecks live policy.
export function pinReadGrant(db,owner,signal) {
  const grant=db.prepare('SELECT * FROM host_pilot WHERE owner=? AND instance=?').get(owner,instance);
  if (!grant) throw Error('Missing grant');
  return async ()=>{
    const ready=verifyGrantTime(db,owner,signal,grant);
    if (ready) (await ready)();
  };
}

function lease(db,owner,key,expand=true) {
  const grant=db.prepare('SELECT * FROM host_pilot WHERE owner=? AND instance=?').get(owner,instance);
  if (!grant || blocked(db) || restricted(db,owner) || process.platform!=='linux' || process.getuid()===0 || process.geteuid()===0 ||
      Date.now()<grant.issued) return null;
  const temporary=key && grant.boot===pendingGrant && grant.scope?.startsWith('owner-v1:') && approved(db,key);
  if (grant.boot===projectGrant || temporary) {
    if (grant.scope?.startsWith('owner-v1:')) {
      try {
        const config=JSON.parse(readFileSync(localPath,'utf8'));
        const cfg=JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8'));
        if (!configuredOwner(cfg,owner) || cfg.tools?.elevated?.enabled!==false ||
            config.directLaunch!==true || globalScope(config)!==grant.scope) return null;
        const manual=new Set(db.prepare("SELECT project FROM owner_access WHERE owner=? AND mode='manual'").all(owner).map(r=>r.project));
        // Read-only owner checks still validate the live grant, its exact
        // workspace and configured projects. Enumerate additional directories
        // only for consumers of the per-project capabilities.
        const projects=eligibleProjects(expand?discoverProjects(config):config,true).filter(([name])=>!manual.has(name))
          .map(([project,settings])=>projectScope({project,settings}));
        return {...grant,global:true,projects};
      } catch { return null; }
    }
    let projects;
    try { projects=JSON.parse(grant.scope); } catch { return null; }
    if (!Array.isArray(projects) || !projects.length || !projects.every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v))) return null;
    return {...grant,projects};
  }
  if (grant.boot!==boot() || Date.now()>=grant.expires || uptime()*1000>=grant.deadline) return null;
  return grant;
}

export function globalAccess(db,owner,key) {
  return lease(db,owner,key,false)?.global===true;
}

const capabilities={hostTerminal:'terminal',hostPreview:'preview'};
const operations=['hostExec','hostCheck','hostService','hostSystem','hostTests',...Object.keys(capabilities)];
export const systemActions=[...fileActions,...serviceActions,'hostBrowser'];
function systemPolicy(owner,cfg,config,global) {
  const channel=['telegram','vk'].find(name=>cfg && pilotOwner(cfg,name)===owner);
  const local=channel && config?.hostControl?.[channel];
  if (!local || cfg.tools?.elevated?.enabled!==false) return {actions:[]};
  const services=Array.isArray(local.services)?local.services:[];
  const roots=local.exchange;
  const folders=['linux','windows'].filter(key=>typeof roots?.[key]==='string' && roots[key].startsWith('/'));
  return {channel,services,roots,folders,actions:systemActions.filter(a=>a==='hostBrowser'
    ? global===true && local.browser===true && browserInstalled()
    : fileActions.includes(a)?folders.length>0:services.length>0)};
}

function permitted({scope,projects,global},op) {
  if (op==='hostExec') return global===true;
  if (projects) return true;
  if (op==='hostSystem') return false;
  if (Object.hasOwn(capabilities,op)) return !!scope?.startsWith(capabilities[op]+':');
  return op!=='hostTests'||/^[a-f0-9]{64}$/.test(scope);
}
function projectAllowed(grant,action,request) {
  if (!permitted(grant,action)) return false;
  if (action!=='hostTests' && !Object.hasOwn(capabilities,action)) return true;
  const hash=projectScope(request);
  return grant.projects?grant.projects.includes(hash):grant.scope.split(':').at(-1)===hash;
}
const startTime=pid=>readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1).split(' ')[19];

export function active(db) {
  const row=db.prepare('SELECT * FROM host_operation WHERE slot=1').get();
  if (!row) return;
  try {
    if (row.boot===boot() && row.started===startTime(row.pid)) return row;
  } catch (e) { if (e.code!=='ENOENT') throw e; }
  if (!db.prepare('DELETE FROM host_operation WHERE id=? AND pid IS ? AND started IS ?').run(row.id,row.pid,row.started).changes)
    return db.prepare('SELECT * FROM host_operation WHERE slot=1').get();
  const receipt=row.action==='hostExec' && db.prepare("SELECT 1 FROM sqlite_master WHERE name='assignment_commands'").get()
    && db.prepare('SELECT exit_code FROM assignment_commands WHERE id=?').get(row.id);
  log(db,row.owner,row.action,receipt?.exit_code==null?'unknown_after_restart':receipt.exit_code===0?'ok':'command_failed');
}

export function hostStatus(db,owner,cfg,direct=true,config) {
  const grant=direct && (!cfg || configuredOwner(cfg,owner))?lease(db,owner):null, current=active(db);
  const policy=grant?.projects?systemPolicy(owner,cfg,config,grant.global):{actions:[]};
  return {profile:!direct||blocked(db)||restricted(db,owner)?'RESTRICTED':grant?.global?'FULL_ACCESS':grant?.projects?'ATLAS_FULL':'TRUSTED',
    mode:grant?.projects?'projects':grant?'pilot':'off',fullAccess:!!grant?.global,unrestrictedHost:!!grant?.global,expires:grant?.expires??undefined,
    projectCount:grant?.projects?.length,systemPrivileges:false,
    projectsPrepared:direct && !blocked(db) && !!db.prepare('SELECT 1 FROM host_pilot WHERE owner=? AND instance=? AND boot=?').get(owner,instance,pendingGrant),
    adapters:adapterStatus(cfg),running:current?.owner===owner?current.action:undefined,
    operations:grant?operations.filter(op=>permitted(grant,op)).concat(policy.actions):[],
    system:policy.actions.some(a=>a!=='hostBrowser')?{services:policy.services,exchange:policy.folders}:undefined,
    recent:db.prepare('SELECT at,action,outcome FROM host_audit WHERE owner=? ORDER BY rowid DESC LIMIT 6').all(owner)};
}

async function hostExec(check,signal,id,{settings,command,receipt}) {
  check();
  const result=await runTerminal(settings?.root??homedir(),command,signal,true,receipt);
  // The caller rechecks the exact grant before returning output or a receipt.
  return {...result,output:sensitive.test(result.output)?'[sensitive output hidden]':result.output};
}

export async function projectTests(check,signal,id,{settings,tests,expected,onStart}) {
  if (!Array.isArray(tests) || tests.length!==1 || !validTest(tests[0])) throw Error();
  const root=settings.root, base=readBase(root,tests,[],expected);
  const warnings=dependencyWarnings(root,base.revision,tests,settings.testProfile);
  const ready=check();
  if (ready) await ready;
  return developInWorktree(root,id,base,async cwd=>{
    const ready=check();
    if (ready) await ready;
    const result={revision:base.revision,warnings};
    onStart?.(base.revision);
    try {
      const {passedCount,skippedCount}=await checkResults(cwd,tests,settings.testProfile==='rmj'?60000:15000,signal,settings.testProfile);
      return {...result,passed:true,passedCount,...(skippedCount && {skippedCount})};
    } catch (e) {
      if (!e.reason) throw e;
      return {...result,passed:false,reason:e.reason==='empty' && e.skippedCount?'omitted':e.reason,line:e.line};
    }
  });
}

// Only unambiguous direct test invocations can be linked as Host command evidence.
// Never persist the command or its arguments.
function testInvocation(command) {
  if (typeof command!=='string' || !/^[\w./@+,:= -]+$/.test(command)) return;
  let words=command.trim().split(/ +/u);
  if (words[0]==='roadctl' && words[1]==='lock') {
    const end=words.indexOf('--');
    if (end<2 || !/^roadctl lock(?: --board [\w./-]+)?(?: --wait \d+[sm]?)?$/u.test(words.slice(0,end).join(' '))) return;
    words=words.slice(end+1);
  }
  if (words[0]==='env' && words[1]==='-i') {
    words=words.slice(2);
    while (/^(?:HOME|PATH|LANG|TZ|ATLAS_RMJ)=[\w./+:-]+$/u.test(words[0])) words.shift();
  }
  if (words[0]==='node' && words[1]==='--test') {
    const tests=words.slice(2);
    while (/^--(?:test-concurrency=[1-9]\d*|test-reporter=tap)$/u.test(tests[0])) tests.shift();
    if (tests.length && tests.every(v=>validTest(v) && !v.endsWith('.py'))) return {runner:'node',tests};
  }
  if (words[0]==='python3' && words[1]==='-m') words=words.slice(2);
  if (words[0]==='pytest') {
    const tests=words.slice(words[1]==='-q'?2:1);
    if (tests.length && tests.every(v=>validTest(v) && v.endsWith('.py'))) return {runner:'pytest',tests};
  }
  if (words.join(' ')==='cargo test') return {runner:'cargo',tests:[]};
  if (/^go test (?:-v )?\.\/\.\.\.$/.test(words.join(' '))) return {runner:'go',tests:[]};
}
export function testCommand(command) {
  return !!testInvocation(command);
}

// Reusing a prior tool call is never a new attempt. Only an explicit fresh
// test referencing a known, finished operation can cross an old binding.
export function priorCommand(db,assignment,binding,call,fingerprint,repeatTest,isTest) {
  const prior=db.prepare(`SELECT id,exit_code AS exitCode,fingerprint,binding FROM assignment_commands WHERE assignment=?
    AND ((binding=? AND call=?) OR (fingerprint=? AND (exit_code IS NULL OR binding<>?)))
    ORDER BY (binding=? AND call=?) DESC, (exit_code IS NULL) DESC, rowid DESC LIMIT 1`)
    .get(assignment,binding,call,fingerprint,binding,binding,call);
  if (prior && prior.fingerprint!==fingerprint) throw Error('Conflicting tool call');
  if (prior?.binding===binding || repeatTest===undefined) return prior;
  if (!prior || !isTest || prior.id!==repeatTest || prior.exitCode===null ||
      !db.prepare("SELECT 1 FROM assignment_test_receipts WHERE id=? AND assignment=? AND kind='hostExec'").get(repeatTest,assignment))
    throw Error('Unconfirmed test operation');
}

// A live turn holds only its own browser. A new lease cannot reuse a page
// from a previous grant, even if the gateway kept the same tool instance.
async function browse({turn,web},token,signal,db,owner,guard) {
  if (!turn || !web) throw Error();
  if (turn.browser && turn.browser.token!==token) {
    await turn.browser.close();
    delete turn.browser;
  }
  turn.browser??={...createTurnBrowser(),token};
  guard();
  const record=startBrowserCheck(db,owner,turn.key,web,turn.browser.scope());
  const result=await turn.browser.run(web,signal);
  guard();
  record?.(result,turn.browser.scope());
  return result;
}

export async function pilotAction(db,owner,action,guard,signal,request) {
  const native=systemActions.includes(action);
  if (!native && !operations.includes(action)) throw Error('Unknown operation');
  guard();
  const key=action==='hostExec'?request?.assignmentKey:undefined;
  const grant=lease(db,owner,key), token=grant?.token;
  if (!token) {
    log(db,owner,action,'denied');
    return {ran:false,reason:'pilot_off'};
  }
  const policy=native && grant.projects?systemPolicy(owner,request.cfg,request.config,grant.global):null;
  if (native?!policy?.actions.includes(action):!projectAllowed(grant,action,request)) {
    log(db,owner,action,'denied');
    return {ran:false,reason:'project_not_granted'};
  }
  const id=randomUUID().replaceAll('-',''), controller=new AbortController();
  const abort=()=>controller.abort();
  const check=()=>{
    guard();
    const current=lease(db,owner,key);
    if (signal?.aborted || controller.signal.aborted || current?.token!==token || (!native && !projectAllowed(current,action,request))) throw Error('Pilot revoked');
  };
  active(db);
  const claimed=db.prepare(`INSERT OR IGNORE INTO host_operation
    SELECT 1,owner,?,?,?,?,? FROM host_pilot WHERE owner=? AND token=? AND NOT EXISTS(SELECT 1 FROM atlas_stop)`)
    .run(id,action,process.pid,startTime(process.pid),boot(),owner,token);
  if (!claimed.changes) return {ran:false,reason:'busy_or_revoked'};
  signal?.addEventListener('abort',abort,{once:true});
  // A read-only sandbox can wait for its original grant. Writes and shell
  // commands keep synchronous revocation checks. Never rerun an operation.
  const settle=()=>{
    const ready=verifyGrantTime(db,owner,controller.signal,grant);
    return ready ? ready.then(check) : check();
  };
  const verify=action==='hostTests'?settle:check;
  let watch;
  try {
    // A clock step can occur between authorizing and claiming the operation.
    // Wait only before dispatch, keep the original slot and never retry a command.
    const pending=settle();
    if (pending) { await pending; check(); }
    watch=setInterval(()=>{try { verify()?.catch(abort); } catch { abort(); }},250);
    if (action==='hostExec' && request.progressKey) {
      const binding=request.progressKey;
      const trusted=key && key===binding && approved(db,key);
      const goal=db.prepare(`SELECT a.id,length(a.goal) AS version FROM assignment_progress a LEFT JOIN assignment_runs r ON r.assignment=a.id AND r.binding=a.binding
        WHERE a.owner=? AND a.binding=? AND a.state='open' AND (r.state='active' OR ?)`).get(owner,binding,Number(!!trusted));
      if (!goal) throw Error('Assignment no longer active');
      const fingerprint=digest(JSON.stringify([request.settings?.root??homedir(),request.command]));
      const test=testInvocation(request.command);
      const prior=priorCommand(db,goal.id,binding,request.call,fingerprint,request.repeatTest,!!test);
      if (prior) return {ran:false,replayed:true,operation:prior.id,exitCode:prior.exitCode};
      db.prepare('INSERT INTO assignment_commands(id,assignment,binding,call,fingerprint) VALUES(?,?,?,?,?)')
        .run(id,goal.id,binding,request.call,fingerprint);
      if (test && !sensitive.test(JSON.stringify([request.project,test.tests])))
        db.prepare(`INSERT INTO assignment_test_receipts(id,assignment,kind,project,inputs,revision)
          VALUES(?,?,'hostExec',?,?,?)`).run(id,goal.id,request.project??null,JSON.stringify(test.tests),request.project?testSnapshot(request.settings?.root):null);
      request={...request,receipt:{id,path:db.location(),runner:test?.runner,version:goal.version,project:request.project}};
    }
    const files=native?startFileCheck(db,owner,request?.progressKey,action,request,policy):undefined;
    let finishTest;
    if (action==='hostTests' && request.progressKey && !sensitive.test(JSON.stringify([request.project,request.tests])))
      request={...request,onStart:revision=>{finishTest=startHostTest(db,owner,id,request,revision);}};
    log(db,owner,action,'started');
    const runAction={hostExec,hostCheck:probe,hostService:gatewayState,hostSystem:systemInfo,hostTests:projectTests,hostTerminal:sessionRequest,hostPreview:sessionRequest}[action];
    const result=action==='hostBrowser'?await browse(request,token,controller.signal,db,owner,check)
      :fileActions.includes(action)?await exchange(action,request,policy.roots,controller.signal)
      :native?await serviceAction(action,request.target,controller.signal,policy.services)
      :await runAction(verify,controller.signal,id,request,owner,token,action);
    // Nothing is running now. A bounded wait can preserve a finished
    // operation after a time correction, never extend a live command.
    clearInterval(watch);
    const ready=settle();
    if (ready) { await ready; check(); }
    if (action==='hostExec' && request.receipt?.runner) {
      const row=db.prepare("SELECT project,revision FROM assignment_test_receipts WHERE id=?").get(id);
      const consistent=row && (!row.project || (row.revision && row.revision===testSnapshot(request.settings?.root)));
      const passed=!!consistent && result.exitCode===0 && result.testsPassed===true;
      db.prepare('UPDATE assignment_test_receipts SET passed=? WHERE id=?').run(Number(passed),id);
      result.testsPassed=passed;
      if (result.exitCode===124) result.hint='Код 124. Возможен таймаут тестов (70 с). Проверь состояние и раздели набор на короткие группы.';
    }
    finishTest?.(result);
    files?.({...result,ran:true});
    log(db,owner,action,result.ok===false?'unverified':result.passed===false?'test_failed':['hostTerminal','hostExec'].includes(action)&&result.exitCode!==0?'command_failed':'ok');
    return action==='services'?{ran:true,services:result}:{ran:true,...result,...(request?.receipt?{operation:id}:{})};
  } catch {
    log(db,owner,action,'interrupted_or_failed');
    throw Error('Pilot incomplete');
  } finally {
    clearInterval(watch);
    if (action==='hostTests') controller.abort();
    signal?.removeEventListener('abort',abort);
    db.prepare('DELETE FROM host_operation WHERE id=?').run(id);
  }
}

// The gateway never evaluates shell text. A short-lived supervisor revalidates the
// local grant independently, including while the gateway event loop is blocked.
function sessionRequest(check,signal,id,{project,files,command,page},owner,token,action) {
  check();
  if (!Array.isArray(files) || !files.length || files.length>4) throw Error();
  if (action==='hostPreview') {
    if (typeof page!=='string'||!page.endsWith('.html')||!files.includes(page)) throw Error();
  } else if (typeof command!=='string' || !command.trim() || Buffer.byteLength(command)>4096 || sensitive.test(command)) throw Error();
  return new Promise((resolve,reject)=>{
    const child=fork(join(instance,'host-access.mjs'),[],{cwd:'/',execArgv:[],stdio:['ignore','ignore','ignore','ipc'],
      env:{HOME:homedir(),PATH:'/usr/bin:/bin'}});
    let result, stopped=false, force;
    const cancel=()=>{
      if (stopped) return;
      stopped=true;
      if (child.connected) child.disconnect();
      force=setTimeout(()=>child.kill('SIGKILL'),3000);
    };
    signal.addEventListener('abort',cancel,{once:true});
    const timeout=setTimeout(cancel,20000);
    child.once('message',value=>{ result=value; });
    const finish=code=>{
      clearTimeout(force);
      clearTimeout(timeout);
      signal.removeEventListener('abort',cancel);
      if (code===0 && result && !stopped && !signal.aborted) resolve(result);
      else reject(Error('Session interrupted'));
    };
    child.on('error',()=>child.pid?cancel():finish(null));
    child.once('exit',finish);
    try { child.send({id,owner,token,project,files,command,page,action},e=>{ if(e) cancel(); }); } catch { cancel(); }
  });
}

async function sessionSupervisor({id,owner,token,project,files,command,page,action}) {
  if (!Object.hasOwn(capabilities,action)) throw Error();
  const db=openJobs(), controller=new AbortController();
  const cancel=()=>controller.abort();
  process.once('disconnect',cancel);
  const check=()=>{
    const grant=lease(db,owner);
    if (!process.connected || controller.signal.aborted || !grant || grant.token!==token ||
        !db.prepare('SELECT 1 FROM host_operation WHERE id=? AND owner=? AND action=?').get(id,owner,action)) throw Error();
    const config=discoverProjects(JSON.parse(readFileSync(join(instance,'local.json'),'utf8')));
    const settings=grant.global?sourceProject(config.projects[project]):config.projects[project];
    if (config.directLaunch!==true || !Object.hasOwn(config.projects,project) ||
        !projectAllowed(grant,action,{project,settings}) ||
        !configuredOwner(JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8')),owner)) throw Error();
    return settings.root;
  };
  const timer=setInterval(()=>{try{check();}catch{cancel();}},500);
  let cwd;
  try {
    const base=readBase(check(),files);
    cwd=mkdtempSync('/tmp/atlas-inputs-');
    writeFileSync(join(cwd,'.git'),'');
    for (const [file,source] of Object.entries(base.originals)) {
      mkdirSync(dirname(join(cwd,file)),{recursive:true});
      writeFileSync(join(cwd,file),source,{flag:'wx',mode:0o600});
    }
    check();
    if (action==='hostPreview') {
      const layouts=await renderPage(cwd,page,undefined,{signal:controller.signal});
      check();
      return {revision:base.revision,layouts};
    }
    const {exitCode,output,truncated}=await runTerminal(cwd,command,controller.signal);
    check();
    if (exitCode===null) throw Error();
    const text=output.replace(/[\p{Cc}\p{Cf}]/gu,c=>c==='\n'||c==='\t'?c:'');
    return {revision:base.revision,exitCode,truncated,untrustedOutput:sensitive.test(text)?'[redacted]':text};
  } finally {
    clearInterval(timer);
    db.close();
    if(cwd) rmSync(cwd,{recursive:true,force:true});
  }
}

async function systemInfo(check,signal) {
  check();
  const mem=readFileSync('/proc/meminfo','utf8');
  const disk=statfsSync(homedir());
  const mib=key=>Math.floor(Number(mem.match(new RegExp('^'+key+':\\s+(\\d+)','m'))?.[1])/1024);
  const gateway=await gatewayState(check,signal);
  check();
  return {...gateway,platform:process.platform,kernel:release(),cores:availableParallelism(),
    load:loadavg().map(n=>Number(n.toFixed(2))),memoryMiB:mib('MemTotal'),availableMiB:mib('MemAvailable'),
    homeFreeMiB:Math.floor(disk.bavail*disk.bsize/1048576),uptimeSeconds:Math.floor(uptime()),
    elevated:process.geteuid()===0,adapters:await adapterDoctor(JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8')),signal)};
}

async function gatewayState(check,signal) {
  check();
  const uid=process.getuid();
  const {stdout}=await run('/usr/bin/systemctl',['--user','show','openclaw-gateway.service','-p','ActiveState','--value'],
    {env:{XDG_RUNTIME_DIR:'/run/user/'+uid},cwd:'/',signal,timeout:2500,maxBuffer:1024});
  const state=stdout.trim();
  return {gateway:['active','inactive','failed','activating','deactivating'].includes(state)?state:'unknown'};
}

export async function probe(check,signal) {
  check();
  const cwd=mkdtempSync('/tmp/atlas-host-check-');
  const git=async (...args)=>{
    check();
    const {stdout}=await run('/usr/bin/git',['-c','core.hooksPath=/dev/null',...args],{cwd,signal,timeout:2500,maxBuffer:2048,
      env:{HOME:cwd,PATH:'/usr/bin:/bin',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_CEILING_DIRECTORIES:'/tmp'}});
    return stdout.trim();
  };
  try {
    await git('init','-q','--template=');
    check();
    const file=join(cwd,'probe.txt');
    writeFileSync(file,'atlas-check\n',{flag:'wx',mode:0o600});
    if (readFileSync(file,'utf8')!=='atlas-check\n') throw Error();
    await git('add','--','probe.txt');
    if (await git('diff','--cached','--name-only')!=='probe.txt') throw Error();
    const version=await git('--version');
    if (!/^git version [0-9.]+$/.test(version)) throw Error();
    return {platform:process.platform,node:process.version,git:version,files:'ok',index:'ok',cleanup:'ok'};
  } finally {
    rmSync(cwd,{recursive:true,force:true});
    if (existsSync(cwd)) throw Error('Cleanup failed');
  }
}

async function main() {
  try {
    const [action,value,project,...extra]=process.argv.slice(2);
    const channelArg=['prepare-full','full-access','prepare-projects','projects','status'].includes(action) && ['telegram','vk'].includes(value);
    const channel=channelArg?value:'telegram', duration=channelArg?undefined:value;
    if (action==='init' && duration && isAbsolute(duration) && project===undefined) {
      // Only a new installation. Preserve every existing local policy, including preview-only.
      writeFileSync(join(instance,'local.json'),JSON.stringify({workspace:duration,directLaunch:true,projects:{}},null,2)+'\n',
        {flag:'wx',mode:0o600});
      console.log('TRUSTED · 0 projects · host off · Gateway '+installedIsolation().level);
      return;
    }
    const granting=['pilot','terminal','preview'].includes(action);
    if (extra.length || (!granting && (project!==undefined || duration!==undefined || !['status','off','test','doctor','projects','prepare-projects','prepare-full','full-access'].includes(action))))
      throw Error();
    if (action==='off') {
      // Local emergency stop must survive a changed owner list or unreadable configuration.
      const db=openJobs();
      try {
        db.exec('BEGIN IMMEDIATE');
        for (const {owner} of db.prepare('SELECT owner FROM host_pilot WHERE instance=?').all(instance)) revokePilot(db,owner);
        db.exec('COMMIT');
        console.log(JSON.stringify({mode:'off',fullAccess:false}));
      } finally { db.close(); }
      return;
    }
    if (action==='test') console.log(JSON.stringify(await probe(()=>{})));
    else {
      const cfg=JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8'));
      if (action==='doctor') { console.log(JSON.stringify(await adapterDoctor(cfg))); return; }
      const owner=pilotOwner(cfg,channel);
      if (!owner) throw Error();
      const db=openJobs();
      try {
        if (['projects','prepare-projects','prepare-full','full-access'].includes(action)) {
          if (cfg.tools?.elevated?.enabled!==false) throw Error();
          grantProjects(db,owner,discoverProjects(JSON.parse(readFileSync(join(instance,'local.json'),'utf8'))),action.startsWith('prepare-'),action==='prepare-full'||action==='full-access');
        }
        if (granting) {
          const config=discoverProjects(JSON.parse(readFileSync(join(instance,'local.json'),'utf8')));
          if (!/^([1-9]|[12][0-9]|30)$/.test(duration) || config.directLaunch!==true ||
              (project!==undefined && !Object.hasOwn(config.projects,project))) throw Error();
          grantPilot(db,owner,Number(duration),project===undefined?undefined:{project,settings:config.projects[project]},action);
        }
        // A read just after granting access can observe an earlier wall time.
        // Wait for this exact grant only, then read the current channel policy.
        const pending=grantClockWait(db,owner);
        const confirm=pending && await pending;
        const current=pending?JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8')):cfg;
        if (pilotOwner(current,channel)!==owner) throw Error();
        const local=JSON.parse(readFileSync(join(instance,'local.json'),'utf8'));
        confirm?.();
        console.log(JSON.stringify(hostStatus(db,owner,current,local.directLaunch===true,local)));
      } finally { db.close(); }
    }
  } catch {
    console.error('Host pilot unavailable. Use the installed module with one allowlisted owner per channel: init /workspace | doctor | status [telegram|vk] | prepare-full [telegram|vk] | full-access [telegram|vk] | prepare-projects [telegram|vk] | projects [telegram|vk] | test | pilot MINUTES (1–30) [PROJECT] | terminal MINUTES PROJECT | preview MINUTES PROJECT | off');
    process.exitCode=1;
  }
}

if (import.meta.main && process.send) process.once('message', async request=>{
  let result;
  try { result=await sessionSupervisor(request); } catch { result=null; }
  if (process.connected) process.send(result,()=>{ if (process.connected) process.disconnect(); });
});
else if (import.meta.main) void main();
