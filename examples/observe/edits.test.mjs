import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editPrompt, parseEdits } from './edits.mjs';

const originals = { 'src/app.js': 'const a = 1;\nconsole.log(a);\n', 'docs/new.md': null };
const edit = (file, before, after) => ({ file, before, after });
const answer = (edits, summary = 'rename the constant') => JSON.stringify({ summary, edits });

test('editPrompt describes the answer format and lists the sources with null for new files', () => {
  const prompt = editPrompt(originals);
  assert.match(prompt, /strict JSON/);
  assert.match(prompt, /"summary"/);
  assert.match(prompt, /"before"/);
  assert.match(prompt, /"after"/);
  assert.deepEqual(JSON.parse(prompt.slice(prompt.indexOf('{', prompt.indexOf('Files')))), originals);
});

test('editPrompt rejects sources that are not a plain map of paths to clean text or null', () => {
  assert.throws(() => editPrompt(null));
  assert.throws(() => editPrompt(['src/app.js']));
  assert.throws(() => editPrompt({ '../etc/passwd': 'text' }));
  assert.throws(() => editPrompt({ 'src/app.js': 5 }));
  assert.throws(() => editPrompt(JSON.parse('{"constructor":"x"}')));
});

test('parseEdits applies one unique replacement and keeps only the affected file', () => {
  const { summary, changes } = parseEdits(answer([edit('src/app.js', 'const a = 1;', 'const a = 2;')]), originals);
  assert.equal(summary, 'rename the constant');
  assert.deepEqual(changes, { 'src/app.js': 'const a = 2;\nconsole.log(a);\n' });
  assert.equal(Object.getPrototypeOf(changes), Object.prototype);
});

test('one fenced json block wrapping the whole answer is accepted', () => {
  const payload = answer([edit('docs/new.md', '', '# Title\n\nBody text.\n')], 'add a doc');
  assert.deepEqual(parseEdits('```json\n' + payload + '\n```', originals),
    { summary: 'add a doc', changes: { 'docs/new.md': '# Title\n\nBody text.\n' } });
  assert.deepEqual(parseEdits('```\n' + payload + '\n```', originals),
    { summary: 'add a doc', changes: { 'docs/new.md': '# Title\n\nBody text.\n' } });
});

test('several non-overlapping edits to one file merge in source order', () => {
  const { changes } = parseEdits(answer([
    edit('src/app.js', 'console.log(a);', 'log(a);\nprint(a);\t'),
    edit('src/app.js', 'const a = 1;', 'const a = 2;'),
  ]), originals);
  assert.deepEqual(changes, { 'src/app.js': 'const a = 2;\nlog(a);\nprint(a);\t\n' });
});

test('exactly 32 edits pass, 33 are rejected', () => {
  const many = { 'big/app.js': Array.from({ length: 33 }, (_, i) => `line ${i};\n`).join('') };
  const edits = n => Array.from({ length: n }, (_, i) => edit('big/app.js', `line ${i};`, `line ${i} ok;`));
  assert.deepEqual(parseEdits(answer(edits(32)), many).changes['big/app.js'],
    Array.from({ length: 32 }, (_, i) => `line ${i} ok;\n`).join('') + 'line 32;\n');
  assert.throws(() => parseEdits(answer(edits(33)), many));
});

test('empty edits keep the summary and change nothing', () => {
  assert.deepEqual(parseEdits(answer([], 'nothing to change'), originals),
    { summary: 'nothing to change', changes: {} });
});

test('bad answers throw without echoing their content', () => {
  const cases = {
    'prose only': 'I would rename the constant.',
    'fence with trailing prose': '```json\n' + answer([]) + '\n```\nHope this helps!',
    'unclosed fence': '```json\n' + answer([]),
    'extra top-level field': '{"summary":"s","edits":[],"why":"because"}',
    'prototype field': '{"summary":"s","edits":[],"__proto__":{}}',
    'non-string summary': '{"summary":5,"edits":[]}',
    'empty summary': '{"summary":"   ","edits":[]}',
    'overlong summary': answer([], 's'.repeat(401)),
    'extra edit field': answer([{ ...edit('src/app.js', 'const a = 1;', 'const a = 2;'), note: 'x' }]),
    'non-string before': answer([edit('src/app.js', 5, 'const a = 2;')]),
    'unknown file': answer([edit('src/other.js', 'const a = 1;', 'const a = 2;')]),
    'prototype file name': answer([edit('__proto__', '', 'x')]),
    'before not found': answer([edit('src/app.js', 'const b = 2;', 'const b = 3;')]),
    'ambiguous before': answer([edit('src/app.js', 'a', 'b')]),
    'overlapping edits': answer([
      edit('src/app.js', 'const a', 'const b'),
      edit('src/app.js', ' a = 1;', ' a = 2;'),
    ]),
    'duplicate before': answer([
      edit('src/app.js', 'const a = 1;', 'const a = 2;'),
      edit('src/app.js', 'const a = 1;', 'const a = 3;'),
    ]),
    'empty before on existing file': answer([edit('src/app.js', '', 'x')]),
    'no-op replacement': answer([edit('src/app.js', 'const a = 1;', 'const a = 1;')]),
    'empty after deletes': answer([edit('src/app.js', 'const a = 1;', '')]),
    'before on a new file': answer([edit('docs/new.md', 'x', '# Title\n')]),
    'second edit on a new file': answer([edit('docs/new.md', '', '# A\n'), edit('docs/new.md', '', '# B\n')]),
    'control character': answer([edit('docs/new.md', '', 'x\u0007y')]),
    'bidi character': answer([edit('docs/new.md', '', 'x\u202ey')]),
    'lone surrogate': answer([edit('docs/new.md', '', 'x\ud800y')]),
    'secret in after': answer([edit('docs/new.md', '', 'KEY = "sk-abcdefghijklmnopqrs";')]),
    'overlong answer': 'x'.repeat(12001),
    'bad originals argument': null,
  };
  for (const [name, text] of Object.entries(cases)) {
    if (name === 'bad originals argument') assert.throws(() => parseEdits(answer([]), null), Error);
    else assert.throws(() => parseEdits(text, originals), Error, name);
  }
});

test('errors carry no fragment of the rejected answer', () => {
  const secret = 'sk-abcdefghijklmnopqrs';
  try {
    parseEdits(answer([edit('docs/new.md', '', `KEY = "${secret}";`)], 'add a key'), originals);
    assert.fail('expected an error');
  } catch (e) {
    assert.ok(e instanceof Error);
    assert.ok(!String(e).includes(secret));
    assert.ok(!String(e).includes('KEY'));
    assert.ok(e.message.length < 60);
  }
});
