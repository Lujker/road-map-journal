import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir, uptime } from 'node:os';
import { discoverProjects } from './projects.mjs';
import { adapterDoctor, adapterStatus } from './host-adapters.mjs';
import { readBase } from './checkout.mjs';
import { developInWorktree } from './worktree.mjs';
import { runChecks, validTest, dependencyWarnings } from './checks.mjs';
import { openJobs } from './jobs.mjs';
import { ownerKey } from './rmj.mjs';

const run = promisify(execFile);
const instance = import.meta.dirname;
const boot = () => readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
const blocked = db => !!db.prepare('SELECT 1 FROM atlas_stop').get();
function log(db,owner,action,outcome) {
  db.prepare('INSERT INTO host_audit(owner,at,action,outcome) VALUES(?,?,?,?)').run(owner,Date.now(),action,outcome);
  db.exec('DELETE FROM host_audit WHERE rowid IN (SELECT rowid FROM host_audit ORDER BY rowid DESC LIMIT -1 OFFSET 200)');
}

export function pilotOwner(cfg) {
  const owners=(cfg.commands?.ownerAllowFrom??[]).filter(s=>/^telegram:[0-9]+$/.test(s))
    .map(s=>ownerKey(cfg,'telegram',s)).filter(Boolean);
  return owners.length===1?owners[0]:null;
}

function projectScope({project,settings}) {
  if (typeof project!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(project) ||
      settings?.allowDevelop!==true || settings.allowEdits!==true || 'rmjProfile' in settings ||
      typeof settings.root!=='string') throw Error('Unsupported project');
  return createHash('sha256').update(JSON.stringify([project,settings.root])).digest('hex');
}

// The model has no grant operation. Only the local CLI calls this function.
export function grantPilot(db,owner,minutes,request) {
  if (!owner || !Number.isInteger(minutes) || minutes<1 || minutes>30 || blocked(db) ||
      process.platform!=='linux' || process.getuid()===0) throw Error('Pilot unavailable');
  const now=Date.now(), duration=minutes*60000;
  db.prepare('INSERT OR REPLACE INTO host_pilot(owner,instance,boot,issued,expires,deadline,token,scope) VALUES(?,?,?,?,?,?,?,?)')
    .run(owner,instance,boot(),now,now+duration,uptime()*1000+duration,randomUUID(),request?projectScope(request):null);
  log(db,owner,'pilot','granted');
}

export function revokePilot(db,owner) {
  db.prepare('DELETE FROM host_pilot WHERE owner=?').run(owner);
  log(db,owner,'pilot','revoked');
}

function lease(db,owner) {
  const grant=db.prepare('SELECT * FROM host_pilot WHERE owner=? AND instance=?').get(owner,instance);
  if (!grant || blocked(db) || process.getuid()===0 || grant.boot!==boot() || Date.now()<grant.issued ||
      Date.now()>=grant.expires || uptime()*1000>=grant.deadline) return null;
  return grant;
}

const operations=['hostCheck','hostService','hostTests'];
const startTime=pid=>readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1).split(' ')[19];

function active(db) {
  const row=db.prepare('SELECT * FROM host_operation WHERE slot=1').get();
  if (!row) return;
  try {
    if (row.boot===boot() && row.started===startTime(row.pid)) return row;
  } catch (e) { if (e.code!=='ENOENT') throw e; }
  if (db.prepare('DELETE FROM host_operation WHERE id=?').run(row.id).changes)
    log(db,row.owner,row.action,'unknown_after_restart');
}

export function hostStatus(db,owner,cfg,direct=true) {
  const grant=direct && (!cfg || pilotOwner(cfg)===owner)?lease(db,owner):null, current=active(db);
  return {profile:!direct||blocked(db)?'RESTRICTED':'TRUSTED',mode:grant?'pilot':'off',fullAccess:false,expires:grant?.expires,
    adapters:adapterStatus(cfg),running:current?.owner===owner?current.action:undefined,
    operations:grant?operations.filter(op=>op!=='hostTests'||grant.scope):[],
    recent:db.prepare('SELECT at,action,outcome FROM host_audit WHERE owner=? ORDER BY rowid DESC LIMIT 6').all(owner)};
}

async function projectTests(check,signal,id,{settings,tests}) {
  if (!Array.isArray(tests) || tests.length!==1 || !validTest(tests[0])) throw Error();
  const root=settings.root, base=readBase(root,tests);
  const warnings=dependencyWarnings(root,base.revision,tests);
  check();
  return developInWorktree(root,id,base,async cwd=>{
    check();
    const result={revision:base.revision,warnings};
    try {
      await runChecks(cwd,tests,15000,signal);
      return {...result,passed:true};
    } catch (e) {
      if (!e.reason) throw e;
      return {...result,passed:false,reason:e.reason,line:e.line};
    }
  });
}

export async function pilotAction(db,owner,action,guard,signal,request) {
  if (!operations.includes(action)) throw Error('Unknown operation');
  guard();
  const grant=lease(db,owner), token=grant?.token;
  if (!token) {
    log(db,owner,action,'denied');
    return {ran:false,reason:'pilot_off'};
  }
  if (action==='hostTests' && (!grant.scope || grant.scope!==projectScope(request))) {
    log(db,owner,action,'denied');
    return {ran:false,reason:'project_not_granted'};
  }
  const id=randomUUID().replaceAll('-',''), controller=new AbortController();
  const abort=()=>controller.abort();
  const check=()=>{
    guard();
    if (signal?.aborted || controller.signal.aborted || lease(db,owner)?.token!==token) throw Error('Pilot revoked');
  };
  active(db);
  const claimed=db.prepare(`INSERT OR IGNORE INTO host_operation
    SELECT 1,owner,?,?,?,?,boot FROM host_pilot WHERE owner=? AND token=? AND NOT EXISTS(SELECT 1 FROM atlas_stop)`)
    .run(id,action,process.pid,startTime(process.pid),owner,token);
  if (!claimed.changes) return {ran:false,reason:'busy_or_revoked'};
  signal?.addEventListener('abort',abort,{once:true});
  const watch=setInterval(()=>{try { check(); } catch { abort(); }},250);
  try {
    check();
    log(db,owner,action,'started');
    const runAction={hostCheck:probe,hostService:gatewayState,hostTests:projectTests}[action];
    const result=await runAction(check,controller.signal,id,request);
    check();
    log(db,owner,action,result.passed===false?'test_failed':'ok');
    return {ran:true,...result};
  } catch {
    log(db,owner,action,'interrupted_or_failed');
    throw Error('Pilot incomplete');
  } finally {
    clearInterval(watch);
    signal?.removeEventListener('abort',abort);
    db.prepare('DELETE FROM host_operation WHERE id=?').run(id);
  }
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
    const [action,duration,project,...extra]=process.argv.slice(2);
    if (action==='init' && duration && isAbsolute(duration) && project===undefined) {
      // Only a new installation. Preserve every existing local policy, including preview-only.
      writeFileSync(join(instance,'local.json'),JSON.stringify({workspace:duration,directLaunch:true,projects:{}},null,2)+'\n',
        {flag:'wx',mode:0o600});
      console.log('TRUSTED · 0 projects · host off');
      return;
    }
    if (extra.length || (project!==undefined && action!=='pilot') || !['status','off','pilot','test','doctor'].includes(action) || (action!=='pilot' && duration!==undefined))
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
      const owner=pilotOwner(cfg);
      if (!owner) throw Error();
      const db=openJobs();
      try {
        if (action==='pilot') {
          const config=discoverProjects(JSON.parse(readFileSync(join(instance,'local.json'),'utf8')));
          if (!/^([1-9]|[12][0-9]|30)$/.test(duration) || config.directLaunch!==true ||
              (project!==undefined && !Object.hasOwn(config.projects,project))) throw Error();
          grantPilot(db,owner,Number(duration),project===undefined?undefined:{project,settings:config.projects[project]});
        }
        const direct=JSON.parse(readFileSync(join(instance,'local.json'),'utf8')).directLaunch===true;
        console.log(JSON.stringify(hostStatus(db,owner,cfg,direct)));
      } finally { db.close(); }
    }
  } catch {
    console.error('Host pilot unavailable. Use the installed module with one Telegram owner: init /workspace | doctor | status | test | pilot MINUTES (1–30) [PROJECT] | off');
    process.exitCode=1;
  }
}

if (import.meta.main) void main();
