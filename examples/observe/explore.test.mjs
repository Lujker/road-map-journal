import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { explore } from './explore.mjs';

const KB = 1024;

// Self-contained fixtures in temp directories: no Git, no network, nothing outside the area.
const area = t => {
  const root = mkdtempSync(join(tmpdir(), 'rmj-explore-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const put = (root, file, data) => {
  mkdirSync(join(root, dirname(file)), { recursive: true });
  writeFileSync(join(root, file), data);
  return file;
};

const read = result => {
  assert.ok(result.length <= 6000);
  return JSON.parse(result);
};

const throws = (run, why, ...hidden) => {
  let message;
  try { run(); } catch (error) { message = error.message; }
  assert.equal(message, why);
  for (const secret of hidden) assert.ok(!message.includes(secret));
};

test('read returns 1-based numbered lines and shows the continuation with nextStart', t => {
  const root = area(t);
  put(root, 'notes.md', Array.from({ length: 250 }, (_, i) => `l${i + 1}`).join('\n'));
  const first = read(explore(root, ['notes.md'], { action: 'read', file: 'notes.md' }));
  assert.deepEqual(first.lines.slice(0, 2), [[1, 'l1'], [2, 'l2']]);
  assert.equal(first.lines.length, 200);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextStart, 201);
  const last = read(explore(root, ['notes.md'], { action: 'read', file: 'notes.md', start: 201 }));
  assert.deepEqual(last.lines[0], [201, 'l201']);
  assert.deepEqual(last.lines.at(-1), [250, 'l250']);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextStart, undefined);
});

test('a start past the end is an empty final page without continuation', t => {
  const root = area(t);
  put(root, 'a.md', 'one\ntwo\n');
  const page = read(explore(root, ['a.md'], { action: 'read', file: 'a.md', start: 3 }));
  assert.deepEqual(page.lines, []);
  assert.equal(page.hasMore, false);
  const mid = read(explore(root, ['a.md'], { action: 'read', file: 'a.md', start: 2 }));
  assert.deepEqual(mid.lines, [[2, 'two']]);
  assert.equal(mid.hasMore, false);
});

test('the whole answer stays within the character budget and names the next line', t => {
  const root = area(t);
  put(root, 'wide.md', Array.from({ length: 300 }, (_, i) => `#${i + 1} ${'x'.repeat(118)}`).join('\n'));
  const result = explore(root, ['wide.md'], { action: 'read', file: 'wide.md' });
  const page = read(result);
  assert.ok(page.lines.length > 0 && page.lines.length < 300);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextStart, page.lines.at(-1)[0] + 1);
});

test('a single long line is clipped, the file itself still counts as fully read', t => {
  const root = area(t);
  put(root, 'oneline.md', `${'y'.repeat(900)}\nend\n`);
  const page = read(explore(root, ['oneline.md'], { action: 'read', file: 'oneline.md' }));
  assert.equal(page.lines[0][1].length, 500);
  assert.deepEqual(page.lines[1], [2, 'end']);
  assert.equal(page.hasMore, false);
});

test('search scans every agreed file and reports file, line and text once per line', t => {
  const root = area(t);
  put(root, 'a.md', 'nothing here\nneedle found\nhas needle twice needle\n');
  put(root, 'src/b.ts', 'const needle = 1;\n');
  put(root, 'c.md', 'no match\n');
  const page = read(explore(root, ['a.md', 'src/b.ts', 'c.md'], { action: 'search', query: 'needle' }));
  assert.deepEqual(page.matches, [
    ['a.md', 2, 'needle found'],
    ['a.md', 3, 'has needle twice needle'],
    ['src/b.ts', 1, 'const needle = 1;'],
  ]);
  assert.equal(page.hasMore, false);
  assert.equal(page.skipped, 0);
});

test('a search with more hits than fit stays in budget and reports hasMore', t => {
  const root = area(t);
  put(root, 'log.md', Array.from({ length: 500 }, (_, i) => `needle ${i} ${'z'.repeat(60)}`).join('\n'));
  const result = explore(root, ['log.md'], { action: 'search', query: 'needle' });
  const page = read(result);
  assert.ok(page.matches.length > 0 && page.matches.length < 500);
  assert.equal(page.hasMore, true);
});

test('symlinks, hardlinks, oversized, non-text and sensitive files are excluded', t => {
  const root = area(t);
  put(root, 'real.md', 'plain\n');
  symlinkSync('real.md', join(root, 'link.md'));
  put(root, 'dir-target/keep.txt', 'x\n');
  symlinkSync('dir-target', join(root, 'linked-dir'));
  put(root, 'hard.md', 'twin\n');
  linkSync(join(root, 'hard.md'), join(root, 'twin.md'));
  writeFileSync(join(root, 'big.md'), 'y'.repeat(128 * KB + 1));
  writeFileSync(join(root, 'bin.md'), Buffer.from([0xc3, 0x28]));
  put(root, 'ctrl.md', 'bad\x0bchar\n');
  put(root, 'hidden.md', '-----BEGIN RSA PRIVATE KEY-----\n');
  put(root, 'exact.md', 'z'.repeat(128 * KB));
  const files = ['real.md', 'link.md', 'linked-dir/inner.md', 'hard.md', 'twin.md', 'big.md', 'bin.md',
    'ctrl.md', 'hidden.md', 'exact.md'];
  for (const [file, why] of [
    ['link.md', 'Unsafe file'], ['linked-dir/inner.md', 'Unsafe file'],
    ['hard.md', 'Unsafe file'], ['twin.md', 'Unsafe file'],
    ['big.md', 'Unsupported file'], ['bin.md', 'Unsupported file'], ['ctrl.md', 'Unsupported file'],
    ['hidden.md', 'Protected file'],
  ]) throws(() => explore(root, files, { action: 'read', file }), why, file, 'plain', 'BEGIN');
  const capped = read(explore(root, files, { action: 'read', file: 'exact.md' }));
  assert.equal(capped.lines[0][1].length, 500);
  const page = read(explore(root, files, { action: 'search', query: 'plain' }));
  assert.deepEqual(page.matches, [['real.md', 1, 'plain']]);
  assert.equal(page.skipped, 8);
});

test('only agreed files are readable and the file list itself is bounded and safe', t => {
  const root = area(t);
  put(root, 'a.md', 'a\n');
  put(root, 'b.md', 'b\n');
  throws(() => explore(root, ['a.md'], { action: 'read', file: 'b.md' }), 'Unknown file', 'b.md');
  throws(() => explore(root, 'a.md', { action: 'search', query: 'x' }), 'Invalid files');
  throws(() => explore(root, ['a.md', '/etc/passwd'], { action: 'search', query: 'x' }), 'Invalid files', 'passwd');
  throws(() => explore(root, ['a.md', '../escape.md'], { action: 'search', query: 'x' }), 'Invalid files', 'escape');
  throws(() => explore(root, ['a.md', 'tokens.json'], { action: 'search', query: 'x' }), 'Invalid files');
  throws(() => explore(root, ['a.md', 'a.md'], { action: 'search', query: 'x' }), 'Invalid files');
  throws(() => explore(root, Array.from({ length: 21 }, (_, i) => `f${i}.md`),
    { action: 'search', query: 'x' }), 'Invalid files');
  const page = read(explore(root, [], { action: 'search', query: 'x' }));
  assert.deepEqual(page, { action: 'search', matches: [], hasMore: false, skipped: 0 });
});

test('the request shape is exact', t => {
  const root = area(t);
  put(root, 'a.md', 'a\n');
  const bad = [
    null, 'read', 7, [], { action: 'read' }, { action: 'read', file: 'a.md', extra: 1 },
    { action: 'read', file: 'a.md', limit: 5 }, { action: 'read', file: 'a.md', start: 0 },
    { action: 'read', file: 'a.md', start: 1.5 }, { action: 'read', file: 'a.md', start: '2' },
    { action: 'read', file: 'a.md', start: -1 }, { action: 'jump', file: 'a.md' },
    { action: 'search' }, { action: 'search', query: '' },
    { action: 'search', query: 'x'.repeat(101) }, { action: 'search', query: 'bad\x07bell' },
    { action: 'search', query: 'x', file: 'a.md' },
  ];
  for (const request of bad) throws(() => explore(root, ['a.md'], request), 'Invalid request');
});

test('the root must be an existing absolute real directory', t => {
  const root = area(t);
  put(root, 'a.md', 'a\n');
  throws(() => explore('examples/observe', ['a.md'], { action: 'search', query: 'x' }), 'Invalid root');
  throws(() => explore(join(root, 'missing'), ['a.md'], { action: 'search', query: 'x' }), 'Invalid root');
  const link = join(root, 'root-link');
  symlinkSync(root, link);
  throws(() => explore(link, ['a.md'], { action: 'search', query: 'a' }), 'Invalid root');
});
