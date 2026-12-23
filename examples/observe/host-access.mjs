import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, uptime } from 'node:os';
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

// The model has no grant operation. Only the local CLI calls this function.
export function grantPilot(db,owner,minutes) {
  if (!owner || !Number.isInteger(minutes) || minutes<1 || minutes>30 || blocked(db) ||
      process.platform!=='linux' || process.getuid()===0) throw Error('Pilot unavailable');
  const now=Date.now(), duration=minutes*60000;
  db.prepare('INSERT OR REPLACE INTO host_pilot(owner,instance,boot,issued,expires,deadline,token) VALUES(?,?,?,?,?,?,?)')
    .run(owner,instance,boot(),now,now+duration,uptime()*1000+duration,randomUUID());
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

export function hostStatus(db,owner) {
  const grant=lease(db,owner);
  return {mode:grant?'pilot':'off',fullAccess:false,expires:grant?.expires,
    operations:grant?['hostCheck','hostService']:[],
    recent:db.prepare('SELECT at,action,outcome FROM host_audit WHERE owner=? ORDER BY rowid DESC LIMIT 6').all(owner)};
}

export async function pilotAction(db,owner,action,guard,signal) {
  if (!['hostCheck','hostService'].includes(action)) throw Error('Unknown operation');
  guard();
  const token=lease(db,owner)?.token;
  if (!token) {
    log(db,owner,action,'denied');
    return {ran:false,reason:'pilot_off'};
  }
  const check=()=>{
    guard();
    if (signal?.aborted || lease(db,owner)?.token!==token) throw Error('Pilot revoked');
  };
  log(db,owner,action,'started');
  try {
    const result=action==='hostCheck' ? await probe(check,signal) : await gatewayState(check,signal);
    check();
    log(db,owner,action,'ok');
    return {ran:true,...result};
  } catch {
    log(db,owner,action,'interrupted_or_failed');
    throw Error('Pilot incomplete');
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
    const [action,duration,...extra]=process.argv.slice(2);
    if (extra.length || !['status','off','pilot','test'].includes(action) || (action!=='pilot' && duration!==undefined))
      throw Error();
    if (action==='test') console.log(JSON.stringify(await probe(()=>{})));
    else {
      const cfg=JSON.parse(readFileSync(join(homedir(),'.openclaw/openclaw.json'),'utf8'));
      const owners=(cfg.commands?.ownerAllowFrom??[]).filter(s=>/^telegram:[0-9]+$/.test(s))
        .map(s=>ownerKey(cfg,'telegram',s)).filter(Boolean);
      if (owners.length!==1) throw Error();
      const db=openJobs();
      try {
        if (action==='pilot') {
          if (!/^([1-9]|[12][0-9]|30)$/.test(duration) ||
              JSON.parse(readFileSync(join(instance,'local.json'),'utf8')).directLaunch!==true) throw Error();
          grantPilot(db,owners[0],Number(duration));
        }
        if (action==='off') revokePilot(db,owners[0]);
        console.log(JSON.stringify(hostStatus(db,owners[0])));
      } finally { db.close(); }
    }
  } catch {
    console.error('Host pilot unavailable. Use the installed module with one Telegram owner: status | test | pilot MINUTES (1–30) | off');
    process.exitCode=1;
  }
}

if (import.meta.main) void main();
