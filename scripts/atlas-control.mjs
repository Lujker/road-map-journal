// Stage a replacement in a private directory outside the loaded plugin. Never edit OpenClaw or start a worker.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { constants, copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { launchEnv, pendingEdit, valid, validateBehavior } from '../examples/observe/rmj.mjs';
import { findBoard, hostOfAgent, loadRegistry, parseHours, providerTable, resolveTarget, splitCommand } from './roadctl.mjs';
import { fingerprint } from './roadctl/fingerprint.mjs';
import { installedIsolation } from '../examples/observe/host-adapters.mjs';
import { executable } from '../examples/observe/host.mjs';
import { profileCommand, readConductor } from './roadctl/launch.mjs';

const modules = 'index local-lease local-run idle-initiative assignment release host-access host-files host-services host-terminal host-adapters board-read analysis-context analysis-session proposal rmj jobs projects autonomy l4 l4-merge queue-control trusted-merge select-agent units limits worker runner glm edits review checkout worktree checks development parallel explore dsh deepseek accounting visual browser browser-network browser-runtime events notify profile journal journal-gate';
const bundle = ['openclaw.plugin.json', ...modules.split(' ').map(name => name + '.mjs')];

// Resolve executables exactly as the restricted launcher would. Never execute a template or probe.
function checkWorker(conductor, profile, env) {
  const profiles = conductor.conductor?.profiles ?? {};
  if (!Object.hasOwn(profiles, profile)) return null;
  const p = profiles[profile];
  function found(cmd) {
    if (!cmd || (cmd.includes('/') && !isAbsolute(cmd))) return 'unresolved';
    const path = executable(cmd, isAbsolute(cmd) ? [''] : env.PATH.split(':'));
    return path ? 'found' : 'missing';
  }
  const checks = { executor: 'unresolved', limits: 'unresolved' };
  try {
    const reg = loadRegistry(env);
    const { argv } = profileCommand(conductor, p, hostOfAgent(p.agent, reg));
    checks.executor = found(argv[0]);
    const cfg = providerTable(reg)[resolveTarget(p.agent, reg).provider];
    const probe = cfg?.probe ?? (cfg?.command ? 'command' : null);
    if (cfg?.kind === 'api') checks.limits = 'not-applicable';
    else if (probe === 'command') checks.limits = found(splitCommand(cfg.command ?? '')[0]);
    else if (probe === 'codex' || probe === 'claude') checks.limits = found(probe);
  } catch { /* Do not expose template arguments or registry contents. */ }
  return checks;
}

function stage([source, project, profile, action, ...rest]) {
  if (!source || !valid(project) || !valid(profile) || (action !== undefined && action !== '--stage') || rest.length)
    throw Error('Usage: ./atlas control PLUGIN_DIR PROJECT PROFILE [--stage]');
  const dir = resolve(source);
  const file = join(dir, 'local.json');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || realpathSync(dir) !== dir)
    throw Error('Use a private local.json in the original Atlas Control directory');
  if (JSON.parse(readFileSync(join(dir, 'openclaw.plugin.json'))).id !== 'atlas-control')
    throw Error('Expected Atlas Control');
  const config = JSON.parse(readFileSync(file));
  const entry = Object.hasOwn(config.projects, project) && config.projects[project];
  if (entry?.allowEdits !== true || entry.allowDevelop !== true || (Object.hasOwn(entry, 'rmjProfile') && entry.rmjProfile !== profile))
    throw Error('Select one existing development project without a conflicting managed profile');
  if (Object.hasOwn(config, 'initiative') || Object.values(config.projects).some(p => Object.hasOwn(p, 'wake')))
    throw Error('Reconcile existing wake sources first');
  if (config.behavior) validateBehavior(config.behavior, parseHours);
  const { root } = entry;
  const board = join(config.workspace, 'projects', project, 'board');
  const home = homedir();
  const env = launchEnv(config);
  if (realpathSync(root) !== root || realpathSync(board) !== board || findBoard(root, undefined, env) !== board ||
      Object.values(config.projects).some(p => p !== entry && realpathSync(p.root) === root))
    throw Error('Check the project root, aliases and board mapping');
  const jobs = join(home, '.local/state/rmj-atlas/jobs.sqlite');
  if (existsSync(jobs)) {
    const db = new DatabaseSync(jobs, { readOnly: true });
    try {
      if (pendingEdit(db, project, root)) throw Error('Reconcile unfinished Atlas edits first');
    } finally { db.close(); }
  }
  const conductor = readConductor(env);
  const result = {
    project, profile, projects: Object.keys(config.projects).length,
    conductor: conductor.state, profileFound: Object.hasOwn(conductor.conductor?.profiles ?? {}, profile),
    helperMatches: fingerprint(join(home, '.local/share/road-map-journal')).sha === fingerprint(import.meta.dirname).sha,
    worker: checkWorker(conductor, profile, env),
    gateway:installedIsolation(), activated: false, mode: 'preview',
  };
  if (!action) return result;

  entry.rmjProfile = profile;
  const candidate = mkdtempSync(join(home, '.atlas-candidate-'));
  try {
    for (const name of bundle)
      copyFileSync(join(import.meta.dirname, '../examples/observe', name), join(candidate, name), constants.COPYFILE_EXCL);
    writeFileSync(join(candidate, 'local.json'), JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    const { id, version } = JSON.parse(readFileSync(join(candidate, 'openclaw.plugin.json')));
    const atlasSources = Object.fromEntries(bundle.filter(f=>f.endsWith('.mjs')).map(f=>
      [f,createHash('sha256').update(readFileSync(join(candidate,f))).digest('hex')]));
    const manifest = { name: id, version, atlasSources, private: true, type: 'module', openclaw: { extensions: ['./index.mjs'] } };
    try {
      const git = (...args) => execFileSync('git',args,{cwd:import.meta.dirname,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
      if (!git('status','--porcelain','--','../examples/observe')) manifest.atlasRevision=git('rev-parse','HEAD');
    } catch { /* A standalone bundle may have no Git checkout. */ }
    writeFileSync(join(candidate, 'package.json'), JSON.stringify(manifest) + '\n', { flag: 'wx', mode: 0o600 });
    const plugin = createRequire(import.meta.url)(join(candidate, 'index.mjs'));
    if (plugin.default.id !== 'atlas-control') throw Error('Invalid staged plugin');
    return { ...result, mode: 'staged', candidate };
  } catch (error) {
    rmSync(candidate, { recursive: true, force: true });
    throw error;
  }
}

try {
  console.log(JSON.stringify(stage(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error instanceof SyntaxError ? 'Invalid Atlas configuration or module' : error.message);
  process.exitCode = 1;
}
