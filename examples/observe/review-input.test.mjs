import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEditInputs } from './review.mjs';

test('accepts large editable originals and read-only tests separately', () => {
  assert.doesNotThrow(() => validateEditInputs({ source: 'a'.repeat(38000) }, { test: 'b'.repeat(38000) }));
});

test('enforces the joined character limit for each group', () => {
  const boundary = { a: 'a'.repeat(20000), b: 'b'.repeat(19999) };
  const over = { ...boundary, b: 'b'.repeat(20000) };
  assert.doesNotThrow(() => validateEditInputs(boundary, boundary));
  assert.throws(() => validateEditInputs(over, {}));
  assert.throws(() => validateEditInputs({}, over));
  assert.doesNotThrow(() => validateEditInputs({}, undefined));
});

test('rejects invalid control characters in either group', () => {
  assert.throws(() => validateEditInputs({ source: 'a\u0000b' }, {}));
  assert.throws(() => validateEditInputs({}, { test: 'a\u0000b' }));
});
