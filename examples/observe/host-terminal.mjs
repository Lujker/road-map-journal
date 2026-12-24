import { homedir, userInfo } from 'node:os';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { readSync, fstatSync, closeSync, existsSync, lstatSync, mkdtempSync, openSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export async function runTerminal(cwd, command, signal, host=false) {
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
        '--','/usr/bin/nice','-n','10','/usr/bin/setpriv','--no-new-privs','--','/bin/bash','--login','-s'] : ['--user','--scope','--quiet','--unit='+unit,'-p','MemoryMax=384M','-p','TasksMax=24','-p','RuntimeMaxSec=20s',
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
        if (host) {
          try {
            const size=fstatSync(fd).size;
            output=Buffer.alloc(Math.min(size,32768));
            output=output.subarray(0,readSync(fd,output,0,output.length,0));
            truncated=keep=size>output.length;
          } catch (error) { reject(error); return; }
        }
        resolve({ ...(keep?{outputFile}:{}), exitCode: stopping?null:code, output: output.toString('utf8'), truncated });
      });
    });
  } finally { if (host && fd!==undefined) closeSync(fd); if (!keep) rmSync(scratch, { recursive: true, force: true }); }
}
