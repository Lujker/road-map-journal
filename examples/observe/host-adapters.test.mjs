import test from 'node:test';
import assert from 'node:assert/strict';
import { adapterStatus, environmentFindings } from './host-adapters.mjs';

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

test('browser and elevated execution respect explicit switches and group denials',()=>{
  const status=adapterStatus({tools:{allow:['*'],deny:['group:runtime','group:ui'],elevated:{enabled:true}},browser:{enabled:true}});
  assert.equal(status.elevated.access,'denied');
  assert.equal(status.browser.access,'denied');
  assert.equal(adapterStatus({browser:{enabled:false}}).browser.access,'disabled');
});

test('environment findings omit private configuration and report repeated owner failures', () => {
  const db = {prepare: () => ({get: (owner) => ({n: owner === 'owner' ? 2 : 0})})};
  const findings = environmentFindings(db, {mcp:{servers:{private:{command:'/nonexistent-private-tool'}}}}, 'owner');
  assert.ok(findings.some(x => x.key === 'local-tool-unavailable'));
  assert.ok(findings.some(x => x.key === 'launch-failures'));
  assert.doesNotMatch(JSON.stringify(findings), /private/);
  assert.ok(!environmentFindings(db, {mcp:{servers:{x:{enabled:false,command:'/nonexistent-private-tool'}}}}, 'other').some(x => x.key === 'local-tool-unavailable' || x.key === 'launch-failures'));
});
