// Standalone systemd user service. Keep recovery independent of the plugin being replaced.
import {execFileSync} from 'node:child_process';
import crypto,{createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {existsSync,readFileSync,writeFileSync,mkdtempSync,renameSync,rmSync,copyFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';

const home=homedir(), live=join(home,'.local/share/openclaw-app/atlas-control-personal');
const state=join(home,'.local/state/rmj-atlas'), status=join(state,'release.json'), request=join(state,'rollback.json');
const unit='openclaw-gateway.service';
const read=p=>JSON.parse(readFileSync(p,'utf8'));
const pkg=dir=>read(join(dir,'package.json'));
const sha=data=>createHash('sha256').update(data).digest('hex');
const run=(bin,args,cwd='/',timeout=45000)=>execFileSync(bin,args,{cwd,timeout,stdio:['ignore','pipe','pipe'],maxBuffer:4<<20});
const ctl=(...args)=>run('/usr/bin/systemctl',['--user',...args]).toString().trim();
const git=(root,...args)=>run('/usr/bin/git',['--no-replace-objects','-c','core.hooksPath=/dev/null',...args],root);
function save(record) {
  writeFileSync(status+'.tmp',JSON.stringify(record)+'\n',{mode:0o600});
  renameSync(status+'.tmp',status);
}
export function swap(a,b) {
  run('/usr/bin/python3',['-I','-c',`import ctypes,sys,os
libc=ctypes.CDLL(None,use_errno=True)
if libc.renameat2(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),2): raise OSError(ctypes.get_errno())`,a,b]);
}
function verify(dir) {
  const m=pkg(dir);
  if (!m.atlasSources['index.mjs'] || !/^[a-f0-9]{40,64}$/.test(m.atlasRevision)) throw Error('Invalid release');
  for(const [name,hash] of Object.entries(m.atlasSources))
    if(!/^[a-z][a-z0-9-]*\.mjs$/.test(name) || sha(readFileSync(join(dir,name)))!==hash) throw Error('Module mismatch');
  if(read(join(dir,'openclaw.plugin.json')).version!==m.version) throw Error('Manifest mismatch');
  return m;
}
export function stage(dir,root,head,bootstrap=false) {
  const m=verify(dir);
  const target=mkdtempSync(dir+'.release-');
  try {
    if(bootstrap) m.atlasSources['release.mjs']='';
    for (const file of ['local-lease.mjs','local-run.mjs','browser.mjs','browser-network.mjs','browser-runtime.mjs'])
      if (!m.atlasSources[file] && git(root,'ls-tree','--name-only',head,'examples/observe/'+file).length) m.atlasSources[file]='';
    if(!m.atlasSources['assignment.mjs'] && git(root,'ls-tree','--name-only',head,'examples/observe/assignment.mjs').length) m.atlasSources['assignment.mjs']='';
    for(const name of [...Object.keys(m.atlasSources),'openclaw.plugin.json']) {
      const data=git(root,'show',head+':examples/observe/'+name);
      writeFileSync(join(target,name),data,{mode:0o600});
      if(name.endsWith('.mjs')) {
        if(sha(data)!==m.atlasSources[name]) run(process.execPath,['--check',join(target,name)]);
        m.atlasSources[name]=sha(data);
      } else {
        const manifest=JSON.parse(data);
        if(manifest.id!=='atlas-control') throw Error('Wrong plugin');
        m.version=manifest.version;
      }
    }
    m.atlasRevision=head;
    writeFileSync(join(target,'package.json'),JSON.stringify(m)+'\n',{mode:0o600});
    for(const name of ['local.json','assignment-report.schema.json'])
      if(existsSync(join(dir,name))) copyFileSync(join(dir,name),join(target,name));
    verify(target);
    return target;
  } catch(e) { rmSync(target,{recursive:true,force:true}); throw e; }
}
export function idle(db) {
  const now=Date.now();
  if(db.prepare(`SELECT 1 FROM jobs WHERE state IN ('starting','running','applying','verify','revising','queued')
    OR (state='review' AND updated>?) UNION ALL SELECT 1 FROM host_operation
    UNION ALL SELECT 1 FROM atlas_batches WHERE state IN ('ready','starting','verify') LIMIT 1`).get(now-600000)) return false;
  const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  const cutoff=now-24*60*60*1000;
  // A result can already be detached from a closed goal while the channel
  // is still accepting it. Expired claims belong to the normal recovery path.
  if(exists.get('assignment_runs') && db.prepare("SELECT 1 FROM pragma_table_info('assignment_runs') WHERE name='due'").get() &&
     db.prepare("SELECT 1 FROM assignment_runs WHERE state='sending' AND due>? LIMIT 1").get(now)) return false;
  if(exists.get('local_work') &&
     db.prepare("SELECT 1 FROM local_work WHERE (phase='claim' OR delivery='sending') AND next>? LIMIT 1").get(now)) return false;
  if(exists.get('idle_history') &&
     db.prepare("SELECT 1 FROM idle_history WHERE announced=-1 AND at>? LIMIT 1").get(now-120000)) return false;
  // A day-old binding alone may be stale. A scheduled recovery is still live.
  if(exists.get('assignment_runs') && exists.get('assignment_progress') && db.prepare(`SELECT 1
    FROM assignment_runs r JOIN assignment_progress a ON a.id=r.assignment AND a.binding=r.binding
    WHERE a.state='open' AND r.state IN ('waiting','checking') LIMIT 1`).get()) return false;
  if(exists.get('assignment_progress') && db.prepare("SELECT 1 FROM assignment_progress WHERE state='open' AND binding IS NOT NULL AND created>=? LIMIT 1").get(cutoff)) return false;
  if(exists.get('assignments') && db.prepare("SELECT 1 FROM assignments WHERE state IN ('active','pending') AND created_at>=? LIMIT 1").get(cutoff)) return false;
  return true;
}
// A slow gateway can return many quick 503s, or spend time on each probe.
// Bound both by monotonic elapsed time. Two 120s windows leave 120s of
// the six-minute service timeout for preparation, swap and restarts.
export async function ready(revision, {
  now=()=>performance.now(), sleep=delay, request=fetch, exec=run,
  port=read(join(home,'.openclaw/openclaw.json')).gateway?.port??18789,
  installed=()=>pkg(live)
}={}) {
  const deadline=now()+120000;
  function budget(limit) {
    const ms=Math.floor(deadline-now());
    if(ms<=0) throw Error('Readiness deadline');
    return Math.min(limit,ms);
  }
  const boot=()=>{
    const info=exec('/usr/bin/systemctl',['--user','show',unit,'-p','MainPID','-p','InvocationID','-p','ActiveState'],'/',budget(3000)).toString();
    const pid=/^MainPID=([1-9]\d*)$/m.exec(info)?.[1], id=/^InvocationID=([a-f0-9]{32})$/m.exec(info)?.[1];
    if(!pid || !id || !/^ActiveState=active$/m.test(info)) throw Error('Gateway not running');
    return pid+':'+id;
  };
  let previous;
  while(now()<deadline) {
    let confirmed;
    try {
      const current=boot();
      const response=await request('http://127.0.0.1:'+port+'/readyz',{redirect:'error',signal:AbortSignal.timeout(budget(1500))});
      const health=await response.json();
      if(response.ok && health?.ready===true) {
        const [pid,id]=current.split(':');
        // On systemd 249, -n restricts the input before -g. A busy gateway
        // can push the startup proof out of that window within seconds.
        const logs=exec('/usr/bin/journalctl',['--user','-u',unit,'_PID='+pid,'_SYSTEMD_INVOCATION_ID='+id,
          '-o','cat','--no-pager','-g','telegram FULL_ACCESS|polling ingress started'],'/',budget(3000)).toString().split('\n');
        const profile=logs.some(line=>{
          if(!line.includes('telegram FULL_ACCESS')) return false;
          if(line.split(/\s+/).includes('revision='+revision)) return true;
          if(!line.includes('Atlas 0.21.0 telegram FULL_ACCESS') || line.includes('revision=')) return false;
          const legacy=installed();
          return legacy.version==='0.21.0' && legacy.atlasRevision===revision;
        });
        const polling=logs.some(line=>line.includes('[telegram]') && line.includes('polling ingress started') &&
          (!line.includes('account=') || line.split(/\s+/).includes('account=default')));
        if(profile && polling && boot()===current && now()<deadline) {
          if(previous===current) return true;
          confirmed=current;
        }
      }
    } catch { /* Startup is still in progress. Never carry a sample across a failed probe. */ }
    previous=confirmed;
    const left=deadline-now();
    if(left>0) await sleep(Math.min(confirmed?1000:2000,left));
  }
  return false;
}
export async function activate(dir,target,record,write,restart,probe) {
  const old=verify(dir).atlasRevision, next=verify(target).atlasRevision;
  if(old===next) throw Error('Same release');
  const pending={...record,status:'activating',current:old,candidate:next,slot:target};
  write(pending);
  try {
    swap(dir,target);
    restart();
    if(!await probe(next)) throw Error('Readiness failed');
    write({status:record.rollback?'rolled_back':'healthy',current:next,previous:old,slot:target});
  } catch(e) {
    if(pkg(dir).atlasRevision===next) swap(dir,target);
    restart();
    const ok=await probe(old);
    write({status:ok?'recovered':'recovery_failed',current:old,failed:next,slot:target});
    throw e;
  }
}
export async function prepareStop(rpc,pid,allowed,now=()=>Date.now()) {
  let suspensionId;
  try {
    const before=pid();
    if(!/^[1-9]\d*$/.test(before)) return false;
    const result=await rpc('gateway.suspend.prepare',{requestId:crypto.randomUUID()});
    if(typeof result?.suspensionId==='string' && result.suspensionId) suspensionId=result.suspensionId;
    if(result?.status!=='ready' || !suspensionId || typeof result.expiresAtMs!=='number' ||
       !Number.isFinite(result.expiresAtMs) || result.expiresAtMs<=now()+5000 || pid()!==before || !await allowed() ||
       result.expiresAtMs<=now()+5000 || pid()!==before) {
      if(suspensionId) await rpc('gateway.suspend.resume',{suspensionId});
      return false;
    }
    return true;
  } catch {
    if(suspensionId) { try { await rpc('gateway.suspend.resume',{suspensionId}); } catch {} }
    return false;
  }
}
async function main() {
  if(process.getuid()===0) throw Error('User service only');
  process.umask(0o077);
  const s=existsSync(status)?read(status):{};
  const start=()=>ctl('restart',unit);
  if(s.status==='activating') {
    if(pkg(live).atlasRevision===s.candidate && verify(s.slot).atlasRevision===s.current) swap(live,s.slot);
    start();
    save({status:await ready(s.current)?'recovered':'recovery_failed',current:s.current,failed:s.candidate});
    return;
  }
  const bootstrap=process.argv[2]==='--bootstrap';
  if(!bootstrap && s.status!=='healthy') return;
  if(bootstrap && s.current) throw Error('Already initialized');
  const local=read(join(live,'local.json')), root=local.projects['atlas-control'].root;
  const current=pkg(live).atlasRevision, head=git(root,'rev-parse','HEAD').toString().trim();
  const rollback=existsSync(request);
  if(!rollback && (head===current || s.checked===head)) return;
  if(!bootstrap && current!==s.current) throw Error('Unexpected installation');
  const db=new DatabaseSync(join(state,'jobs.sqlite'),{readOnly:true});
  if(!idle(db) || ctl('is-active',unit)!=='active') return;
  if(!bootstrap) {
    const sessions=new DatabaseSync(join(home,'.openclaw/agents/main/agent/openclaw-agent.sqlite'),{readOnly:true});
    const last=sessions.prepare('SELECT max(updated_at) AS at FROM session_windows').get().at;
    sessions.close();
    if(Date.now()-last<90000) return;
  }
  const {pilotOwner,globalAccess}=await import(join(live,'host-access.mjs'));
  const {ownerConfig}=await import(join(live,'autonomy.mjs'));
  const owner=pilotOwner(read(join(home,'.openclaw/openclaw.json')),'telegram');
  const allowed=async()=>{
    if(!idle(db) || !owner || !globalAccess(db,owner)) return false;
    const project=ownerConfig(db,local,owner).projects['atlas-control'];
    if(!project.trustedMerge) return false;
    if(rollback) return read(request).owner===owner && read(request).revision===current && s.previous===verify(s.slot).atlasRevision;
    if(bootstrap) return true;
    const {reviewedRange}=await import(join(live,'release.mjs'));
    return reviewedRange(db,owner,'atlas-control',project,current,head);
  };
  if(!await allowed()) {
    console.log('Update deferred: owner, mode or reviewed history did not match');
    return;
  }
  const target=rollback?s.slot:stage(live,root,head,bootstrap);
  if(!rollback && !bootstrap && JSON.stringify(pkg(live).atlasSources)===JSON.stringify(pkg(target).atlasSources)
    && pkg(live).version===pkg(target).version) {
    rmSync(target,{recursive:true});
    save({...s,checked:head});
    return;
  }
  const rpc=(method,params)=>JSON.parse(run(process.execPath,[join(home,'.local/share/openclaw-app/node_modules/openclaw/openclaw.mjs'),'gateway','call',method,'--params',JSON.stringify(params),'--json']).toString());
  copyFileSync(join(live,'local.json'),join(target,'local.json'));
  if(!await prepareStop(rpc,()=>ctl('show',unit,'-p','MainPID','--value'),allowed)) {
    if(!rollback) rmSync(target,{recursive:true,force:true});
    return;
  }
  // Persist recovery information before stopping the suspended gateway.
  save({status:'activating',current,candidate:pkg(target).atlasRevision,slot:target});
  ctl('stop',unit);
  await activate(live,target,{rollback},save,start,ready);
  if(rollback) rmSync(request,{force:true});
  if(!rollback && s.slot?.startsWith(live+'.release-') && s.slot!==target && !s.slot.slice(live.length).includes('/'))
    rmSync(s.slot,{recursive:true,force:true});
}
if(import.meta.main) main().catch(e=>{console.error('Atlas update failed:',e.message.split('\n')[0]);process.exitCode=1;});
