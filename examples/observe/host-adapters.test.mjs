import test from 'node:test';
import assert from 'node:assert/strict';
import { adapterStatus, environmentFindings, gatewayIsolation, watchGateway, workerPolicy } from './host-adapters.mjs';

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

test('explicit hook policy and unknown gateway grants remain distinct',()=>{
  const inspect=hooks=>adapterStatus({plugins:{entries:{'atlas-control':{hooks}}}}).conversationHooks;
  assert.equal(inspect({}),'check-gateway');
  assert.equal(inspect({allowConversationAccess:false}),'blocked');
  assert.equal(inspect({allowConversationAccess:true,allowPromptModification:false}),'blocked');
  assert.equal(inspect({allowConversationAccess:true}),'configured');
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

test('gateway isolation requires observed delegated controllers and exec policy', () => {
  const files = {'/proc/42/cgroup':'0::/user.slice/openclaw.service/gateway',
    '/sys/fs/cgroup/user.slice/openclaw.service/cgroup.controllers':'cpu io memory',
    '/sys/fs/cgroup/user.slice/openclaw.service/cgroup.subtree_control':'cpu io memory',
    '/sys/fs/cgroup/user.slice/openclaw.service/cgroup.procs':'',
    '/sys/fs/cgroup/user.slice/openclaw.service/agent-exec/cgroup.subtree_control':'cpu io memory',
    '/sys/fs/cgroup/user.slice/openclaw.service/agent-exec/cpu.weight':'10',
    '/sys/fs/cgroup/user.slice/openclaw.service/agent-exec/io.max':'8:0 rbps=100'};
  const read = path => { if (!(path in files)) throw Error('missing'); return files[path]; };
  assert.deepEqual(gatewayIsolation(42, read), {level:'isolated',missing:[]});
  const absent=()=>{throw Object.assign(Error(),{code:'ENOENT'});};
  assert.equal(gatewayIsolation(42,path=>path.includes('/agent-exec/')?absent():read(path)).level,'partial');
  files['/sys/fs/cgroup/user.slice/openclaw.service/cgroup.subtree_control']='cpu memory';
  assert.deepEqual(gatewayIsolation(42, read), {level:'partial',missing:['io']});
  files['/sys/fs/cgroup/user.slice/openclaw.service/cgroup.controllers']='memory pids';
  files['/proc/42/cgroup']='0::/user.slice/openclaw.service';
  assert.deepEqual(gatewayIsolation(42, read), {level:'shared',missing:['cpu','io']});
  for (const path of ['0::/docker/123','0::/user.slice/openclaw.service/custom','3:memory:/']) {
    files['/proc/42/cgroup']=path;
    assert.equal(gatewayIsolation(42,read).level,'unknown');
  }
  assert.equal(gatewayIsolation(null, read).level, 'unknown');
  assert.equal(gatewayIsolation(41, read).level, 'unknown');
});

test('Gateway limits new work on pressure and recovers after a quiet minute', t=>{
  const service=new AbortController(), turns=new Map();
  t.after(()=>service.abort());
  const host={memory:3*1024**3,cpus:2,load:0};
  let now=0;
  t.mock.timers.enable({apis:['setInterval']});
  watchGateway(service.signal,turns,()=>now,()=>host);
  assert.deepEqual(workerPolicy(),{parallel:2,defer:null});
  host.load=2;
  assert.deepEqual(workerPolicy(),{parallel:1,defer:'cpu'});
  host.load=0;
  host.memory=1024**3;
  assert.deepEqual(workerPolicy(),{parallel:1,defer:'memory'});
  host.memory*=3;
  now=1300;
  assert.deepEqual(workerPolicy(),{parallel:1,defer:'gateway'});
  t.mock.timers.tick(1000);
  for (let i=0;i<60;i++) {
    assert.equal(workerPolicy().defer,'gateway');
    now+=1000;
    t.mock.timers.tick(1000);
  }
  assert.deepEqual(workerPolicy(),{parallel:2,defer:null});
  turns.set('request',true);
  assert.deepEqual(workerPolicy(),{parallel:2,defer:'owner'});
  service.abort();
  assert.equal(workerPolicy().defer,null);
});
