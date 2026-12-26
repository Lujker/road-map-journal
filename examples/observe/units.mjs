import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const call = (program, args) => exec(program, args, { timeout: 10000, maxBuffer: 65536 });

async function inspect(id) {
  const name = `rmj-atlas-${id}.service`;
  try {
    const { stdout } = await call('/usr/bin/systemctl', ['--user', 'show', name,
      '--property=Id,LoadState,ActiveState,SubState,Description,Transient,FreezerState,ExecStart']);
    const p = Object.fromEntries(stdout.trim().split('\n').map(line => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    if (p.LoadState === 'not-found') return { state: 'absent' };
    if (p.Id !== name || p.Transient !== 'yes' || p.Description !== `rmj-atlas-${id}` ||
        !p.ExecStart?.startsWith(`{ path=${process.execPath} ; argv[]=${process.execPath} ${worker} ${id} ;`)) return { state: 'unknown' };
    if (p.ActiveState === 'inactive' || p.ActiveState === 'failed') return { state: 'ended' };
    if (p.ActiveState !== 'active' || p.SubState !== 'running') return { state: 'unknown' };
    if (p.FreezerState === 'frozen') return { state: 'paused' };
    if (p.FreezerState !== 'running') return { state: 'unknown' };
    return { state: 'running' };
  } catch { return { state: 'unknown' }; }
}

export async function unit(action, id, guard = () => {}, lowImpact = false) {
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) ||
      !['start', 'status', 'pause', 'resume', 'stop'].includes(action)) return { state: 'unknown' };
  const name = `rmj-atlas-${id}.service`;
  const before = await inspect(id);
  if (action === 'status') return before;
  guard();
  if (action === 'start') {
    if (before.state !== 'absent') return before;
    try {
      // Atlas workers are sibling services, outside OpenClaw's agent-exec limits.
      let limits = ['--property=Nice=5','--property=IOSchedulingClass=best-effort','--property=IOSchedulingPriority=6'];
      if (lowImpact) {
        const cpu = readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(\d+)/m)?.[1];
        if (cpu === undefined) return { state: 'unknown' };
        limits = [`--property=CPUAffinity=${cpu}`, '--property=Nice=15',
          '--property=IOSchedulingClass=idle', '--property=MemoryHigh=1G'];
      }
      await call('/usr/bin/systemd-run', ['--user', '--collect', `--unit=${name}`, `--description=rmj-atlas-${id}`,
        '--property=Type=exec', '--property=UMask=0077', '--property=StandardOutput=null', '--property=StandardError=null',
        '--property=RuntimeMaxSec=1795', '--property=TimeoutStopSec=10', '--property=Restart=no',
        '--property=TasksMax=256', '--property=MemoryMax=2G', ...limits, '--', process.execPath, worker, id]);
    } catch { return { state: 'unknown' }; }
    return inspect(id);
  }
  if (!['running', 'paused'].includes(before.state)) return before;
  try {
    if (action === 'pause' && before.state === 'running') await call('/usr/bin/systemctl', ['--user', 'freeze', name]);
    if (action === 'resume' && before.state === 'paused') await call('/usr/bin/systemctl', ['--user', 'thaw', name]);
    if (action === 'stop') await call('/usr/bin/systemctl', ['--user', 'stop', name]);
    const after = await inspect(id);
    if (action === 'stop' && after.state === 'absent') return { state: 'ended' };
    return after;
  } catch { return { state: 'unknown' }; }
}
