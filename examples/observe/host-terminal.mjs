import { homedir, userInfo } from 'node:os';
import { dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { startFileCheck } from './assignment.mjs';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readSync, fstatSync, closeSync, existsSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// The scope can survive Gateway loss. Record only the shell exit code in the original job database.
if (process.argv[1]===import.meta.filename && process.argv[2]==='--assignment') {
  const [id,path,launcher,version,project]=process.argv.slice(3);
  const input=readFileSync(0,'utf8');
  const fingerprint=createHash('sha256').update(JSON.stringify([process.cwd(),input.slice(0,-1)])).digest('hex');
  const db=new DatabaseSync(path,{timeout:2000});
  const started=readFileSync('/proc/self/stat','utf8').split(') ').at(-1).split(' ')[19];
  if (!input.endsWith('\n') || !db.prepare(`UPDATE host_operation SET pid=?,started=? WHERE id=? AND pid=? AND action='hostExec'
      AND NOT EXISTS(SELECT 1 FROM atlas_stop) AND EXISTS(
        SELECT 1 FROM assignment_commands c JOIN assignment_progress a ON c.assignment=a.id AND c.binding=a.binding
        WHERE c.id=host_operation.id AND a.owner=host_operation.owner AND a.state='open' AND c.exit_code IS NULL AND c.fingerprint=? AND length(a.goal)=?)`)
      .run(process.pid,started,id,Number(launcher),fingerprint,Number(version)).changes) process.exit(125);
  // This child can outlive the gateway. Keep the receipt and file observation
  // together even if no launcher survives to consume stdout.
  const call=db.prepare(`SELECT a.owner,c.binding FROM assignment_commands c JOIN assignment_progress a
    ON a.id=c.assignment AND a.binding=c.binding WHERE c.id=? AND length(a.goal)=?`).get(id,Number(version));
  if (!call) process.exit(125);
  const observe=startFileCheck(db,call.owner,call.binding,'hostExec',{project:project||undefined,settings:{root:process.cwd()}});
  // Reserve time for the receipt before the 90 s dynamic tool deadline.
  // Only bound recognised standalone tests. Never shorten arbitrary shell operations.
  const test=db.prepare("SELECT 1 FROM assignment_test_receipts WHERE id=? AND kind='hostExec' AND passed IS NULL").get(id);
  const {status}=runAssignmentShell(input,test?'70s':null);
  if (status!==null) {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE assignment_commands SET exit_code=? WHERE id=?').run(status,id);
    try { observe?.({ran:true,operation:id,exitCode:status}); }
    finally { db.exec('COMMIT'); }
  }
  db.close();
  process.exit(status??125);
}

export function runAssignmentShell(input,limit) {
  const shell=['/bin/bash','--login','-s'];
  const [file,...args]=limit?['/usr/bin/timeout','--kill-after=4s',limit,...shell]:shell;
  return spawnSync(file,args,{input,stdio:['pipe','inherit','inherit']});
}

// An exit code alone is not a collected test. Read the bounded summary
// from the already open descriptor even if the visible log was truncated.
export function nonEmptyTestRun(runner,text) {
  switch (runner) {
  case 'node': return /^(?:# |ℹ )pass [1-9]\d*\s*$/mu.test(text) && /^(?:# |ℹ )fail 0\s*$/mu.test(text);
  case 'pytest': return /\b[1-9]\d* passed(?:,| in )/u.test(text);
  case 'cargo': return /^test result: ok\. [1-9]\d* passed; 0 failed;/mu.test(text);
  case 'go': return /^--- PASS: \S+/mu.test(text) && /^ok\s+\S+/mu.test(text);
  default: return false;
  }
}

export async function runTerminal(cwd, command, signal, host=false, receipt) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || realpathSync(cwd) !== cwd ||
      typeof command !== 'string' || !command || (!host && Buffer.byteLength(command) > 4096) || command.includes('\0') ||
      (!host && (!existsSync(join(cwd, '.git')) || !lstatSync(join(cwd, '.git')).isFile())) || (host && (process.getuid()===0 || process.geteuid()===0))) throw Error('Invalid terminal request');
  signal?.throwIfAborted();
  const scratch = mkdtempSync('/tmp/atlas-terminal-');
  let fd, keep=false;
  const outputFile=join(scratch,'output.log');
  try {
    if (host) fd=openSync(outputFile,'wx+',0o600);
    const dotgit = join(scratch, 'git');
    if (!host) closeSync(openSync(dotgit, 'wx'));
    return await new Promise((resolve, reject) => {
      const unit='atlas-terminal-'+randomUUID()+'.scope';
      const env={XDG_RUNTIME_DIR:'/run/user/'+process.getuid(),PATH:'/usr/bin:/bin'};
      if (host) Object.assign(env,{USER:userInfo().username,LOGNAME:userInfo().username,SHELL:'/bin/bash',HOME:homedir(),LANG:'C.UTF-8',PATH:[dirname(process.execPath),join(homedir(),'.local/bin'),'/usr/local/bin','/usr/bin','/bin'].join(':')});
      const args = host ? ['--user','--scope','--quiet','--unit='+unit,
        '--','/usr/bin/nice','-n','10','/usr/bin/setpriv','--no-new-privs','--',
        ...(receipt?[process.execPath,import.meta.filename,'--assignment',receipt.id,receipt.path,String(process.pid),String(receipt.version),receipt.project??'']:['/bin/bash','--login','-s'])] : ['--user','--scope','--quiet','--unit='+unit,'-p','MemoryMax=384M','-p','TasksMax=24','-p','RuntimeMaxSec=20s',
        '--','/usr/bin/nice','-n', '15', '/usr/bin/setpriv','--no-new-privs','--', '/usr/bin/prlimit', '--cpu=10', '--fsize=8388608', '--nofile=256', '--', '/usr/bin/bwrap',
        '--unshare-all', '--cap-drop','ALL','--die-with-parent', '--new-session', '--clearenv',
        '--setenv', 'PATH', '/runtime:/usr/bin:/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'LANG', 'C.UTF-8',
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
        '--ro-bind', realpathSync('/usr/bin'), '/usr/bin', '--ro-bind', realpathSync('/usr/lib'), '/usr/lib',
        '--ro-bind', realpathSync('/usr/lib64'), '/usr/lib64', '--ro-bind', realpathSync(process.execPath), '/runtime/node', '--ro-bind', cwd, '/work', '--ro-bind', dotgit, '/work/.git',
        '--chdir', '/work', '--', '/bin/sh', '-s'];
      const child = spawn('/usr/bin/systemd-run', args, { cwd:host?cwd:'/',detached:true,
        env, stdio:host?['pipe',fd,fd]:'pipe' });

      let output = Buffer.alloc(0), truncated = false;
      const collect = chunk => {
        const remaining = 8192 - output.length;
        if (chunk.length > remaining) truncated = true;
        if (remaining > 0) output = Buffer.concat([output, chunk.subarray(0, remaining)]);
      };
      if (!host) { child.stdout.on('data', collect); child.stderr.on('data', collect); }
      let stopping;
      const cancel = () => {
        if (stopping) return;
        // A scope can outlive the launcher. Kill both, including descendants in new sessions.
        stopping=new Promise(done=>execFile('/usr/bin/systemctl',
          ['--user','kill','--kill-who=all','--signal=KILL',unit],{env,cwd:'/',timeout:2000},()=>done()));
        if (child.pid && child.exitCode===null && child.signalCode===null) {
          try { process.kill(-child.pid,'SIGKILL'); } catch { child.kill('SIGKILL'); }
        }
      };
      child.stdin.on('error', e=>{ if(e.code!=='EPIPE') cancel(); });
      child.stdin.end(command+'\n');
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      const timer = host?undefined:setTimeout(cancel,15000);
      child.once('error', reject);
      child.once('close', async code => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        await stopping;
        let testsPassed;
        if (host) {
          try {
            const size=fstatSync(fd).size;
            output=Buffer.alloc(Math.min(size,32768));
            output=output.subarray(0,readSync(fd,output,0,output.length,0));
            truncated=keep=size>output.length;
            if (receipt?.runner) {
              const tail=Buffer.alloc(Math.min(size,8192));
              const n=readSync(fd,tail,0,tail.length,size-tail.length);
              testsPassed=code===0 && !stopping && nonEmptyTestRun(receipt.runner,tail.toString('utf8',0,n));
            }
          } catch (error) { reject(error); return; }
        }
        resolve({ ...(keep?{outputFile}:{}),...(testsPassed!==undefined?{testsPassed}:{}), exitCode: stopping?null:code, output: output.toString('utf8'), truncated });
      });
    });
  } finally { if (host && fd!==undefined) closeSync(fd); if (!keep) rmSync(scratch, { recursive: true, force: true }); }
}
