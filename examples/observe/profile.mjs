import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sensitive } from './checkout.mjs';

const names = ['USER.md', 'SOUL.md', 'IDENTITY.md', 'MEMORY.md'];
const maxFile = 49152, maxArchive = 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const safeDir = path => {
  const full = resolve(path);
  if (realpathSync(full) !== full || !lstatSync(full).isDirectory()) throw Error('Unsafe directory');
  return full;
};
const privateDir = path => {
  const dir = safeDir(path), stat = lstatSync(dir);
  if (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw Error('Unsafe directory');
  return dir;
};
const text = bytes => {
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (value.includes('\0') || sensitive.test(value)) throw Error('Invalid content');
  return value;
};
const read = (path, limit) => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('Invalid file');
    const bytes = readFileSync(fd);
    if (bytes.length > limit || bytes.length !== stat.size) throw Error('Invalid file');
    return bytes;
  } finally { closeSync(fd); }
};
const writeNew = (path, content) => {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(fd, 0o600); writeFileSync(fd, content); } finally { closeSync(fd); }
};

export function exportProfile(workspace, destination) {
  const root = safeDir(workspace), target = resolve(destination);
  privateDir(dirname(target));
  const files = {};
  for (const name of names) {
    let bytes;
    try { bytes = read(join(root, name), maxFile); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    files[name] = text(bytes);
  }
  const bytes = Buffer.from(JSON.stringify({ version: 1, files }) + '\n');
  if (bytes.length > maxArchive) throw Error('Invalid profile');
  writeNew(target, bytes);
  return { files: Object.keys(files), digest: digest(bytes) };
}

export function importProfile(source, emptyWorkspace, expectedDigest) {
  if (typeof expectedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(expectedDigest)) throw Error('Invalid digest');
  const input = resolve(source);
  safeDir(dirname(input));
  const bytes = read(input, maxArchive);
  if (digest(bytes) !== expectedDigest) throw Error('Digest mismatch');
  let profile;
  try { profile = JSON.parse(text(bytes)); } catch { throw Error('Invalid profile'); }
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) || Object.keys(profile).sort().join(',') !== 'files,version' || profile.version !== 1 ||
      !profile.files || typeof profile.files !== 'object' || Array.isArray(profile.files)) throw Error('Invalid profile');
  for (const [name, value] of Object.entries(profile.files)) {
    if (!names.includes(name) || typeof value !== 'string') throw Error('Invalid profile');
    const content = Buffer.from(value);
    if (content.length > maxFile || text(content) !== value) throw Error('Invalid profile');
  }
  const target = resolve(emptyWorkspace);
  privateDir(dirname(target));
  mkdirSync(target, { mode: 0o700 });
  chmodSync(target, 0o700);
  for (const [name, value] of Object.entries(profile.files)) writeNew(join(target, name), value);
  return { files: Object.keys(profile.files), digest: expectedDigest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, ...args] = process.argv.slice(2);
    let result;
    if (action === 'export' && args.length === 2) result = exportProfile(...args);
    else if (action === 'import' && args.length === 3) result = importProfile(...args);
    else throw Error('Invalid arguments');
    console.log(JSON.stringify(result));
  } catch { console.error('Profile operation failed'); process.exitCode = 1; }
}
