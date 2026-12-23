import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serviceAction } from './host-services.mjs';

test('empty allowlist needs no systemctl', async () => {
  assert.deepEqual(await serviceAction('services', null, null, []), []);
});

test('rejects unsafe configuration and targets before execution', async () => {
  for (const name of ['--all.service', '*.service', 'openclaw.service', 'atlas.service', 'rmj.service', 'gateway.service', 'foo.socket']) {
    await assert.rejects(serviceAction('serviceStart', name, null, [name]));
  }
  await assert.rejects(serviceAction('serviceStart', 'other.service', null, ['safe.service']));
  await assert.rejects(serviceAction('unknown', 'safe.service', null, ['safe.service']));
});
