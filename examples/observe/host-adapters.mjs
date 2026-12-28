import { availableParallelism, loadavg } from 'node:os';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, accessSync, statfsSync, constants } from 'node:fs';

// Configuration is a prerequisite. Per-agent, channel and runtime policies can still deny access.
export function adapterStatus(cfg = {}) {
  const tools = cfg.tools ?? {};
  const hooks=cfg.plugins?.entries?.['atlas-control']?.hooks;
  const conversationHooks=hooks?.allowConversationAccess===false || hooks?.allowPromptModification===false
    ? 'blocked' : hooks?.allowConversationAccess===true ? 'configured' : 'check-gateway';
  const allow = Array.isArray(tools.allow) ? tools.allow : null;
  const deny = Array.isArray(tools.deny) ? tools.deny : [];
  const permitted = name => {
    const group = name==='exec'?'group:runtime':name==='browser'?'group:ui':'group:fs';
    const matches = list => list.includes(name) || list.includes(group) || list.includes('*');
    if (matches(deny)) return 'denied';
    if (allow && !matches(allow)) return 'not-allowed';
    return 'requires-runtime-check';
  };
  let windowsInterop = false;
  try {
    windowsInterop = process.platform === 'linux' && /microsoft/i.test(readFileSync('/proc/sys/kernel/osrelease','utf8')) &&
      existsSync('/proc/sys/fs/binfmt_misc/WSLInterop');
  } catch { /* No WSL interop. */ }
  return {
    conversationHooks,
    windows: { interopDetected: windowsInterop, access: 'requires-runtime-check' },
    browser: { enabled: cfg.browser?.enabled === true, access: cfg.browser?.enabled === true ? permitted('browser') : 'disabled' },
    mcp: { configured: Object.keys(cfg.mcp?.servers ?? {}).length > 0, access: 'requires-runtime-check' },
    fs: { workspaceOnly: tools.fs?.workspaceOnly === true, read: permitted('read'), write: permitted('write'), edit: permitted('edit') },
    exec: { access: permitted('exec') },
    elevated: { enabled: tools.elevated?.enabled === true, access: tools.elevated?.enabled === true ? permitted('exec') : 'disabled' },
  };
}

// Fixed local probes only. Never invoke a configured MCP server or open the browser.
export async function adapterDoctor(cfg,signal) {
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const {browser}=await import('./visual.mjs');
  const status=adapterStatus(cfg);
  status.gateway=installedIsolation();
  const executable = path => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  };
  const probe=async (file,args,env={})=>{
    try {
      const {stdout}=await promisify(execFile)(file,args,{cwd:'/',env,signal,timeout:3000,maxBuffer:4096,encoding:'buffer'});
      return stdout;
    } catch { return null; }
  };
  if (status.windows.interopDetected) {
    const data=await probe('/mnt/c/Windows/System32/wsl.exe',['--version'],{WSL_INTEROP:process.env.WSL_INTEROP});
    const version=data?.toString('utf16le').split('\n')[0].match(/\b\d+(?:\.\d+){2,3}\b/)?.[0];
    status.windows.wslVersion=version??'unverified';
  }
  status.windows.socketPresent = status.windows.interopDetected && !!process.env.WSL_INTEROP && existsSync(process.env.WSL_INTEROP);
  status.browser.offlineRendererPresent = executable(browser()+'/chrome-headless-shell');
  status.browser.nativePresent = ['/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/google-chrome'].some(executable);
  status.browser.nativeAccess = status.browser.access;
  const {browserInstalled}=await import('./browser-runtime.mjs');
  status.browser.isolatedInstalled=browserInstalled();
  status.mcp.reachable = 'unverified';
  status.elevated.currentProcessElevated = typeof process.geteuid === 'function' && process.geteuid() === 0;
  status.sandbox=!!await probe('/usr/bin/bwrap',['--unshare-all','--die-with-parent','--ro-bind','/usr','/usr',
    '--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--','/usr/bin/true']);
  return status;
}

// Read-only, bounded probes; unavailable evidence is omitted.
export function environmentFindings(db, config = {}, owner) {
  const findings = [];
  try {
    const disk = statfsSync('/');
    if (disk.blocks > 0 && disk.bavail / disk.blocks < 0.1)
      findings.push({key:'disk-low', text:'На системном диске свободно менее 10%. Стоит проверить, что занимает место, до очистки.'});
  } catch {}
  let missing = false;
  for (const server of Object.values(config.mcp?.servers ?? {}).slice(0, 32)) {
    if (!server || server.enabled === false || typeof server.command !== 'string' || !server.command.startsWith('/')) continue;
    try { accessSync(server.command, constants.X_OK); } catch (e) { if (e.code === 'ENOENT' || e.code === 'EACCES') missing = true; }
  }
  if (missing) findings.push({key:'local-tool-unavailable', text:'Настроенный локальный инструмент недоступен для запуска. Стоит проверить его установку и настройки.'});
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM launch_failures WHERE owner=? AND at>=?').get(owner, Date.now()-86400000);
    if (row.n >= 2) findings.push({key:'launch-failures', text:'За последние сутки повторялись отказы запуска. Стоит сверить журнал исполнителей.'});
  } catch {}
  return findings;
}

// Reports observed cgroup configuration, not a guarantee of future process placement.
export function gatewayIsolation(pid = process.pid, read = readFileSync) {
  const unknown = {level:'unknown', missing:[]};
  if (!Number.isSafeInteger(pid) || pid <= 0) return unknown;
  try {
    const relative = /^0::(.+)$/m.exec(read(`/proc/${pid}/cgroup`, 'utf8'))?.[1];
    if (!relative || relative.split('/').includes('..')) return unknown;
    const match = /^(\/.*\.service)(\/gateway)?$/.exec(relative);
    if (!match) return unknown;
    const root = `/sys/fs/cgroup${match[1]}`;
    const controllers = ['cpu','io','memory'];
    const words = path => new Set(read(path, 'utf8').trim().split(/\s+/));
    const available = words(`${root}/cgroup.controllers`);
    const missing = controllers.filter(x => !available.has(x));
    if (!match[2]) return {level:'shared', missing};
    if (missing.length) return {level:'partial', missing};
    const exec = `${root}/agent-exec`;
    try {
      const enabled = words(`${root}/cgroup.subtree_control`);
      const delegated = words(`${exec}/cgroup.subtree_control`);
      const missing = controllers.filter(x => !enabled.has(x) || !delegated.has(x));
      const ready = !missing.length && !read(`${root}/cgroup.procs`, 'utf8').trim() &&
        read(`${exec}/cpu.weight`, 'utf8').trim()==='10' && read(`${exec}/io.max`, 'utf8').trim();
      return {level:ready?'isolated':'partial', missing};
    } catch (e) {
      return e.code==='ENOENT' ? {level:'partial',missing} : unknown;
    }
  } catch { return unknown; }
}

// The installer is outside the service. Never report its own cgroup as the Gateway's.
export function installedIsolation() {
  let pid;
  try {
    pid=Number(execFileSync('/usr/bin/systemctl',['--user','show','openclaw-gateway.service','-p','MainPID','--value'],
      {timeout:1500,stdio:['ignore','pipe','ignore']}));
  } catch { return gatewayIsolation(null); }
  return gatewayIsolation(pid);
}

// Sample in the Gateway only. A delayed timer and a maintenance tick may wake in either order.
let sample;
const loadSample=()=>({memory:process.availableMemory(),cpus:availableParallelism(),load:loadavg()[0]});
export function watchGateway(signal, turns, clock=()=>performance.now(), load=loadSample) {
  if (signal.aborted) return;
  let due=clock()+1000, until=0;
  const read=()=>{
    const now=clock();
    if (now-due>=250) until=now+60000;
    return now<until;
  };
  const current=()=>({...load(),lag:read(),owner:turns.size>0});
  sample=current;
  const timer=setInterval(()=>{ read(); due=clock()+1000; },1000);
  timer.unref();
  signal.addEventListener('abort',()=>{
    clearInterval(timer);
    if (sample===current) sample=undefined;
  },{once:true});
}

export function workerPolicy() {
  if (!sample) return {parallel:2,defer:null};
  const {lag,owner,memory,cpus,load}=sample();
  const pressure=lag?'gateway':memory<2*1024**3?'memory':load>=cpus?'cpu':null;
  return {parallel:pressure || cpus<2 ? 1 : 2, defer:pressure || (owner?'owner':null)};
}
