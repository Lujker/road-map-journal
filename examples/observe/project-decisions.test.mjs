import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execute } from './project-decisions.mjs';

test('curated decisions are isolated, previewed, replaced and revoked with history', () => {
  const root = mkdtempSync(join(tmpdir(), 'decisions-'));
  try {
    const board = name => { const dir = join(root, name); mkdirSync(join(dir, 'cards'), { recursive: true }); writeFileSync(join(dir, 'config.json'), '{"board_version":1}'); writeFileSync(join(dir, 'private-chat.txt'), 'private conversation'); return dir; };
    const a = board('a'), b = board('b');
    const add = { action: 'add', id: 'D1', decision: 'First decision', source: 'owner note', date: '2026-12-16' };
    const preview = execute(a, 'preview', add);
    assert.throws(() => execute(a, 'apply', { ...add, decision: 'unreviewed' }, preview.base), /Stale/);
    assert.throws(() => execute(b, 'apply', add, preview.base), /Stale/);
    execute(a, 'apply', add, preview.base);
    assert.throws(() => execute(a, 'apply', add, preview.base), /Stale/);
    assert.deepEqual(execute(b, 'list'), []);
    const replace = { ...add, action: 'replace', decision: 'Second decision' };
    const replacement = execute(a, 'preview', replace);
    assert.equal(replacement.previous.decision, 'First decision');
    execute(a, 'apply', replace, replacement.base);
    assert.equal(execute(a, 'list')[0].decision, 'Second decision');
    const revoke = { action: 'revoke', id: 'D1', source: 'owner note', date: '2026-12-16' };
    execute(a, 'apply', revoke, execute(a, 'preview', revoke).base);
    assert.deepEqual(execute(a, 'list'), []);
    const history = execute(a, 'history', 'D1');
    assert.deepEqual(history.map(x => x.action), ['add', 'replace', 'revoke']);
    assert.ok(!JSON.stringify(history).includes('private conversation'));
    assert.throws(() => execute(a, 'preview', replace), /state/);
    assert.throws(() => execute(a, 'preview', { ...add, id: 'D2', date: '2026-02-30' }), /Invalid/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
