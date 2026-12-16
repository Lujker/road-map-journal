#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateBehavior } from '../examples/observe/rmj.mjs';
import { parseHours } from './roadctl.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const setup = fileURLToPath(new URL('./setup-atlas.mjs', import.meta.url));
const privateParent = path => {
  const parent = dirname(resolve(path)), stat = lstatSync(parent);
  if (realpathSync(parent) !== parent || !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw Error('Expected a private, owner-controlled directory');
};
const read = path => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw Error('Invalid backup');
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) throw Error('Backup changed while reading');
    return bytes;
  } finally { closeSync(fd); }
};
const writeNew = (path, bytes) => {
  privateParent(path);
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
};

function main(args) {
  const [action, ...rest] = args;
  if (action === 'export' && rest.length === 1) {
    const behavior = validateBehavior(JSON.parse(execFileSync(process.execPath, [setup, '--export-preset'], { encoding: 'utf8' })), parseHours);
    const bytes = Buffer.from(JSON.stringify({ version: 1, behavior }) + '\n');
    writeNew(rest[0], bytes);
    return { mode: 'exported', sha256: hash(bytes), behavior };
  }
  if (action === 'import' && (rest.length === 3 || (rest.length === 4 && rest[3] === '--apply'))) {
    const [source, expected, target] = rest;
    if (!/^[a-f0-9]{64}$/.test(expected)) throw Error('Expected the SHA-256 recorded at export');
    const bytes = read(source);
    if (hash(bytes) !== expected) throw Error('Backup digest mismatch');
    const backup = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!backup || typeof backup !== 'object' || Array.isArray(backup) || Object.keys(backup).sort().join(',') !== 'behavior,version' || backup.version !== 1)
      throw Error('Invalid backup');
    const behavior = validateBehavior(backup.behavior, parseHours);
    privateParent(target);
    if (lstatSync(target, { throwIfNoEntry: false })) throw Error('Preset destination already exists');
    if (rest[3]) writeNew(target, JSON.stringify(behavior, null, 2) + '\n');
    return { mode: rest[3] ? 'imported' : 'preview', behavior, next: 'Use ./atlas --guide --preset FILE or ./atlas --preset FILE --root DIR to bind this machine.' };
  }
  throw Error('Usage: ./atlas backup export FILE | import FILE SHA256 NEW_PRESET [--apply]');
}

try { console.log(JSON.stringify(main(process.argv.slice(2)), null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
