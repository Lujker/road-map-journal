// The owner chooses a trusted checkout. Keep dependency and credential setup in Hub.
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { executable } from '../examples/observe/host.mjs';

function verify(checkout) {
  for (const file of ['gateway.py', 'scripts/install-unix.sh', 'scripts/start-unix.sh', 'scripts/social-mcp-hub-bridge.mjs']) {
    const path = join(checkout, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path)
      throw Error('Expected a Social MCP Hub checkout with ' + file);
  }
}

function fetchCheckout(checkout, source, commit) {
  const stage = mkdtempSync(join(dirname(checkout), '.atlas-hub-'));
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0' };
  const git = (...args) => execFileSync('git', args, { cwd: stage, stdio: 'ignore',
    env });
  try {
    git('init', '--quiet');
    git('fetch', '--depth=1', '--no-tags', source, commit);
    git('checkout', '--detach', commit);
    verify(stage);
    execFileSync('mv', ['-T', '--no-clobber', stage, checkout]);
    if (lstatSync(stage, { throwIfNoEntry: false })) throw Error();
  } catch {
    throw Error('Could not prepare Hub. Check repository access, revision and destination.');
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    apply: { type: 'boolean' }, source: { type: 'string' }, commit: { type: 'string' },
  } });
  const { source, commit, apply } = values;
  if (positionals.length !== 1 || (source === undefined) !== (commit === undefined))
    throw Error('Usage: ./atlas hub CHECKOUT [--source URL --commit SHA] [--apply]');
  const checkout = resolve(positionals[0]);
  if (source !== undefined) {
    if (!isAbsolute(source)) {
      let url;
      try { url = new URL(source); } catch { throw Error('Invalid Hub source.'); }
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw Error('Use HTTPS without credentials or an absolute local path.');
    }
    if (!/^[0-9a-f]{40}$/.test(commit) || realpathSync(dirname(checkout)) !== dirname(checkout))
      throw Error('Use a full commit SHA and an existing destination parent.');
    if (lstatSync(checkout, { throwIfNoEntry: false })) throw Error('Destination exists. Review it and rerun without --source and --commit.');
  } else verify(checkout);
  const missing = ['uv', 'git'].filter(name => !executable(name, (process.env.PATH ?? '').split(':').filter(d => d.startsWith('/'))));
  const installer = join(checkout, 'scripts/install-unix.sh');
  if (apply && !missing.length) {
    if (source) fetchCheckout(checkout, source, commit);
    try {
      execFileSync(installer, [], { cwd: checkout, stdio: ['ignore', 2, 2] });
    } catch {
      throw Error('Hub setup failed. If uv cannot find the requested Python download, check uv --version and use a current uv. Retry ./atlas hub CHECKOUT --apply without the source flags.');
    }
  }
  const mode = missing.length ? 'blocked' : apply ? 'installed' : 'preview';
  console.log(JSON.stringify({ mode, installer, commit, missing,
    next: missing.length ? 'Install missing tools first.' : apply ? 'Start scripts/start-unix.sh in the Hub checkout when ready.'
      : 'Review the installer. --apply downloads dependencies and initializes local Hub settings.' }, null, 2));
  if (missing.length) process.exitCode = 1;
} catch (error) { console.error(error.message); process.exitCode = 1; }
