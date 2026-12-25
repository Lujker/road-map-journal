import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('bundle includes idle-initiative exactly once', () => {
  const source = readFileSync(new URL('./atlas-control.mjs', import.meta.url), 'utf8');
  const match = source.match(/^const modules = '([^']*)';$/m);
  assert.ok(match, 'modules list must exist');
  assert.equal(match[1].split(' ').filter(name => name === 'idle-initiative').length, 1);
});
