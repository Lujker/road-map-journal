import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const serviceActions=['services','serviceStart','serviceStop','serviceRestart','serviceStatus'];
const exec = promisify(execFile);
const safe = name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.service$/.test(name) && !/(gateway|openclaw|atlas|rmj|road-map-journal)/i.test(name);

export async function serviceAction(operation, target, signal, allowed) {
  const commands = { serviceStart: 'start', serviceStop: 'stop', serviceRestart: 'restart', serviceStatus: 'status' };
  if (process.platform!=='linux' || !process.geteuid() || !Array.isArray(allowed) || allowed.length>24 || !allowed.every(safe)) throw new Error('Invalid service configuration');
  if (operation !== 'services' && (!Object.hasOwn(commands, operation) || !safe(target) || !allowed.includes(target))) throw new Error('Service operation denied');
  const run = async args => {
    try {
      const { stdout } = await exec('/usr/bin/systemctl', ['--user', '--no-pager', ...args], {
        cwd: '/', env: { XDG_RUNTIME_DIR: `/run/user/${process.getuid()}`, LANG: 'C' },
        signal, timeout: 5000, maxBuffer: 8192,
      });
      return stdout;
    } catch { throw new Error('Service operation failed'); }
  };
  const inspect = async name => {
    const output = await run(['show', '--property=Id,Names,LoadState,ActiveState', '--', name]);
    const fields = Object.fromEntries(output.trim().split('\n').map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));
    if (fields.Id !== name || fields.LoadState !== 'loaded' || !fields.Names || !fields.Names.split(' ').every(safe)) throw new Error('Service operation denied');
    if (!/^(active|inactive|activating|deactivating|failed|reloading|maintenance)$/.test(fields.ActiveState)) throw new Error('Service operation failed');
    return { name, state: fields.ActiveState };
  };
  if (operation === 'services') {
    const results=[];
    for (const name of new Set(allowed)) results.push(await inspect(name));
    return results;
  }
  const state = await inspect(target);
  if (operation === 'serviceStatus') return state;
  await run([commands[operation], '--', target]);
  return inspect(target);
}
