import test from 'node:test';
import assert from 'node:assert/strict';
import { adapterStatus } from './host-adapters.mjs';

test('adapter inventory reports config boundaries without disclosing service names or credentials', () => {
  const status = adapterStatus({browser:{enabled:false}, tools:{allow:['read'], fs:{workspaceOnly:true}, elevated:{enabled:false}},
    mcp:{servers:{'private-service':{token:'private-token'}}}});
  assert.equal(status.fs.workspaceOnly,true);
  assert.equal(status.fs.read,'requires-runtime-check');
  assert.equal(status.fs.write,'not-allowed');
  assert.equal(status.exec.access,'not-allowed');
  assert.equal(status.browser.enabled,false);
  assert.equal(status.mcp.configured,true);
  assert.equal(status.elevated.enabled,false);
  assert.doesNotMatch(JSON.stringify(status),/private-service|private-token/);
});

test('deny takes precedence and an unspecified allow list requires runtime verification', () => {
  assert.equal(adapterStatus({tools:{allow:['exec'],deny:['exec']}}).exec.access,'denied');
  assert.equal(adapterStatus().exec.access,'requires-runtime-check');
});
