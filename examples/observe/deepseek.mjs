import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Resolve only the API key. Never mount DSH's home, unrelated grants, plugins or .env.
export function dshInstall(home = homedir()) {
  const dir = join(home, '.nvm/versions/node/v24.21.0/lib/node_modules/@deepseek-ai/dsh');
  const pkg = JSON.parse(readFileSync(join(dir,'package.json'), 'utf8'));
  if (pkg.name !== '@deepseek-ai/dsh' || pkg.version !== '0.2.0-rc.2') throw Error();
  return dir;
}

export function deepseekKey(home = homedir()) {
  const file = join(home, '.dsh/.credentials.yaml');
  const st = lstatSync(file);
  if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.nlink !== 1 ||
      realpathSync(file) !== file || st.size > 65536) throw Error();
  const yaml = createRequire(join(dshInstall(home), 'package.json'))('yaml');
  const key = yaml.parse(readFileSync(file, 'utf8'), { maxAliasCount: 0 })?.refs?.DEEPSEEK_API_KEY;
  if (typeof key !== 'string' || !/^sk-[\w-]{16,200}$/.test(key)) throw Error();
  return key;
}

// OpenClaw exec SecretRef protocol. Never include a parser diagnostic or input in errors.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const req = JSON.parse(readFileSync(0,'utf8'));
    if (req.protocolVersion !== 1 || req.provider !== 'atlasdsh' || JSON.stringify(req.ids) !== '["deepseek"]') throw Error();
    process.stdout.write(JSON.stringify({protocolVersion:1, values:{deepseek:deepseekKey()}}));
  } catch { process.exitCode = 1; }
}
