import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { validPath, sensitive } from './checkout.mjs';
import { cleanText } from './edits.mjs';

const MAX_FILES = 20;
const MAX_BYTES = 128 * 1024;
const MAX_QUERY = 100;
const MAX_CHARS = 6000;
const MAX_LINES = 200;
const MAX_LINE = 500;
const MAX_MATCHES = 500;

const plain = o => o !== null && typeof o === 'object' && !Array.isArray(o) &&
  (Object.getPrototypeOf(o) === Object.prototype || Object.getPrototypeOf(o) === null);
const shaped = (o, keys) => Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

// Keep every returned text piece valid clean text even when a cut lands inside a surrogate pair.
const clip = value => {
  let piece = value.length > MAX_LINE ? value.slice(0, MAX_LINE) : value;
  while (piece && !cleanText(piece)) piece = piece.slice(0, -1);
  return piece;
};

const wanted = request => {
  if (!plain(request)) throw Error('Invalid request');
  if (request.action === 'read') {
    if (!shaped(request, ['action', 'file']) && !shaped(request, ['action', 'file', 'start'])) throw Error('Invalid request');
    if (request.start !== undefined && (!Number.isInteger(request.start) || request.start < 1)) throw Error('Invalid request');
    return { action: 'read', file: request.file, start: request.start ?? 1 };
  }
  if (request.action === 'search') {
    if (!shaped(request, ['action', 'query'])) throw Error('Invalid request');
    if (typeof request.query !== 'string' || !request.query || request.query.length > MAX_QUERY ||
        !cleanText(request.query)) throw Error('Invalid request');
    return { action: 'search', query: request.query };
  }
  throw Error('Invalid request');
};

// Every path component must be a real entry and none may be a symlink; hardlinks, oversized,
// non-text and sensitive files stay out. Error texts carry no user data.
const lines = (root, file) => {
  let current = root, stat;
  for (const part of file.split('/')) {
    current = join(current, part);
    try { stat = lstatSync(current); } catch { throw Error('Unavailable file'); }
    if (stat.isSymbolicLink()) throw Error('Unsafe file');
  }
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Unsafe file');
  if (stat.size > MAX_BYTES) throw Error('Unsupported file');
  let bytes, value;
  try { bytes = readFileSync(current); } catch { throw Error('Unavailable file'); }
  if (bytes.length > MAX_BYTES) throw Error('Unsupported file');
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw Error('Unsupported file'); }
  if (!cleanText(value)) throw Error('Unsupported file');
  if (sensitive.test(value)) throw Error('Protected file');
  return (value.endsWith('\n') ? value.slice(0, -1) : value).split('\n');
};

// Fits the answer into the budget by dropping whole trailing entries, never mid-entry.
const fitted = (page, count) => {
  let n = count;
  while (n > 0 && JSON.stringify(page(n)).length > MAX_CHARS) n--;
  return JSON.stringify(page(n));
};

export function explore(cwd, files, request) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw Error('Invalid root');
  let real;
  try { real = realpathSync(cwd); } catch { throw Error('Invalid root'); }
  if (real !== cwd) throw Error('Invalid root');
  return exploreFiles(files, request, file => lines(cwd, file));
}

export function exploreFiles(files, request, loadRows) {
  if (!Array.isArray(files) || files.length > MAX_FILES || !files.every(validPath) ||
      new Set(files).size !== files.length) throw Error('Invalid files');
  const agreed = new Set(files);
  const want = wanted(request);
  if (want.action === 'read') {
    if (!agreed.has(want.file)) throw Error('Unknown file');
    const all = loadRows(want.file);
    const window = all.slice(want.start - 1, want.start - 1 + MAX_LINES)
      .map((text, at) => [want.start + at, clip(text)]);
    return fitted(n => {
      const answer = { action: 'read', file: want.file, start: want.start, lines: window.slice(0, n),
        hasMore: want.start - 1 + n < all.length };
      if (answer.hasMore) answer.nextStart = want.start + n;
      return answer;
    }, window.length);
  }
  const matches = [];
  let skipped = 0, overflow = false;
  for (const file of files) {
    let rows;
    try { rows = loadRows(file); } catch { skipped++; continue; }
    for (let at = 0; at < rows.length; at++) {
      if (!rows[at].includes(want.query)) continue;
      if (matches.length === MAX_MATCHES) { overflow = true; break; }
      matches.push([file, at + 1, clip(rows[at])]);
    }
    if (overflow) break;
  }
  return fitted(n => ({ action: 'search', matches: matches.slice(0, n),
    hasMore: overflow || n < matches.length, skipped }), matches.length);
}
