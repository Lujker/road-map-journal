// The owner chooses a trusted checkout. Keep dependency and credential setup in Hub.
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { executable } from '../examples/observe/host.mjs';

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { apply: { type: 'boolean' } } });
  if (positionals.length !== 1) throw Error('Usage: ./atlas hub CHECKOUT [--apply]');
  const checkout = realpathSync(positionals[0]);
  for (const file of ['gateway.py', 'scripts/install-unix.sh', 'scripts/start-unix.sh', 'scripts/social-mcp-hub-bridge.mjs']) {
    const path = join(checkout, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path)
      throw Error('Expected a Social MCP Hub checkout with ' + file);
  }
  const missing = ['uv', 'git'].filter(name => !executable(name, (process.env.PATH ?? '').split(':').filter(d => d.startsWith('/'))));
  const installer = join(checkout, 'scripts/install-unix.sh');
  if (values.apply && !missing.length)
    execFileSync(installer, [], { cwd: checkout, stdio: ['ignore', 2, 2] });
  const mode = missing.length ? 'blocked' : values.apply ? 'installed' : 'preview';
  console.log(JSON.stringify({ mode, installer, missing,
    next: missing.length ? 'Install missing tools first.' : values.apply ? 'Start scripts/start-unix.sh in the Hub checkout when ready.'
      : 'Review the installer. --apply downloads dependencies and initializes local Hub settings.' }, null, 2));
  if (missing.length) process.exitCode = 1;
} catch (error) { console.error(error.message); process.exitCode = 1; }
