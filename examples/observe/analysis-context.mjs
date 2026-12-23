import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { gitFor, sensitive, validPath } from './checkout.mjs';

const limit = 40000;
function fail(reason) {
  const code = 'ATLAS_CONTEXT_' + reason;
  throw Object.assign(new Error(code), { code });
}

function repository(root, expected) {
  let revision;
  try {
    if (!isAbsolute(root) || realpathSync(root) !== root) fail('REPOSITORY');
    const git = gitFor(root);
    if (git('rev-parse', '--show-toplevel').toString().trim() !== root) fail('REPOSITORY');
    revision = git('rev-parse', '--verify', 'HEAD').toString().trim();
  } catch { fail('REPOSITORY'); }
  if (expected !== undefined && expected !== revision) fail('REVISION');
  return revision;
}

function readBlob(root, revision, file) {
  if (!validPath(file)) fail('PATH');
  const git = gitFor(root);
  let data;
  try {
    const entry = git('ls-tree', revision, '--', file).toString();
    if (!/^100(?:644|755) blob [0-9a-f]+\t/.test(entry)) fail('FILE');
    data = git('cat-file', 'blob', revision + ':' + file);
  } catch (e) { fail(e.code === 'ENOBUFS' ? 'SIZE' : 'FILE'); }
  let source;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(data); }
  catch { fail('TEXT'); }
  if (source.includes('\0')) fail('TEXT');
  // Only ignore unquoted Python references in the detector. Scan the entire file before selecting excerpts.
  const scan = file.endsWith('.py') ? source.replace(
    /\b(?:owner_)?token[ \t]*=[ \t]*(?:secrets\.token_hex\(\d+\)|load_owner_token\(CONFIG\)|self\.(?:owner|admin)_token)(?=[ \t]*(?:if\s|[,)]|$))/gm,
    '') : source;
  if (sensitive.test(scan)) fail('SENSITIVE');
  return source;
}

export function readAnalysisFile(root, revision, file) {
  if (!revision) fail('REVISION');
  return readBlob(root, repository(root, revision), file);
}

// Prefer a window around the most specific identifier in the request.
function excerpt(source, size, task) {
  const words = task.match(/[\p{L}\d_]{4,80}/gu) ?? [];
  const lower = source.toLowerCase();
  let hit = 0;
  for (const word of words.sort((a,b) => b.length-a.length).slice(0, 40)) {
    const index = lower.indexOf(word.toLowerCase());
    if (index >= 0) { hit = index; break; }
  }
  let start = Math.max(0, Math.min(source.length-size, hit-Math.floor(size/3)));
  let end = start+size;
  if (/[\uDC00-\uDFFF]/.test(source[start])) start++;
  if (/[\uD800-\uDBFF]/.test(source[end-1])) end--;
  return { start, end, total: source.length };
}

export function context(root, files, expected, task='') {
  if (!Array.isArray(files) || files.length > 4 || new Set(files).size !== files.length) fail('PATH');
  if (!files.length) return { revision: '', text: '', truncated: [] };
  const revision = repository(root, expected);
  const parts = files.map(file => ({file, header:'\n--- '+file+' ---\n', source:readBlob(root,revision,file)}));
  // Allocate small files first, sharing the remaining space among the larger files.
  let remaining = limit - parts.reduce((sum,p) => sum+p.header.length, 0);
  const truncated = [];
  for (const [i,p] of [...parts].sort((a,b) => a.source.length-b.source.length).entries()) {
    const size = Math.floor(remaining/(parts.length-i));
    if (p.source.length > size) {
      const range = excerpt(p.source, size-80, task);
      truncated.push({file:p.file,...range});
      p.source = '[excerpt '+range.start+'..'+range.end+' of '+range.total+' UTF-16 units]\n'+p.source.slice(range.start,range.end);
    }
    remaining -= p.source.length;
  }
  return { revision, text:parts.map(p => p.header+p.source).join(''), truncated };
}
