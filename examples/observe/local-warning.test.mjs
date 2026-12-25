import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { expiryWarning, stopText } from './local-run.mjs';

test('предупреждение показывается за последние 24 часа с временем МСК', () => {
  const expires=Date.UTC(2026,0,2,12,34,56);
  assert.match(expiryWarning(expires,expires-86400000), /02\.01\.2026.*15:34:56.*МСК/);
  assert.equal(expiryWarning(expires,expires-86400001),'');
  assert.equal(expiryWarning(expires,expires),'');
  assert.equal(expiryWarning(null,expires),'');
});

test('пауза reports описана как прежнее правило', () => {
  assert.match(stopText({reason:'reports'}),/прежнему правилу: 10 отчётов без ответа/);
});
