import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { openJobs } from './jobs.mjs';
import { beginProgress, digest, discoverProgress } from './assignment.mjs';
import { join } from 'node:path';
import { runTerminal } from './host-terminal.mjs';

test('the command records its exit after launcher loss and a duplicate claim cannot run it twice',async t=>{
  const cwd=mkdtempSync('/tmp/atlas-receipt-'), db=openJobs(cwd);
  t.after(()=>{db.close();rmSync(cwd,{recursive:true,force:true})});
  const key=JSON.stringify(['owner','s','r']), id=beginProgress(db,'owner',key,'one task',undefined,true);
  const command='sleep 0.3; echo once >> count; exit 7';
  db.prepare("INSERT INTO assignment_commands VALUES('cmd',?,?,'call',?,NULL)").run(id,key,digest(JSON.stringify([cwd,command])));
  db.exec("INSERT INTO host_operation VALUES(1,'owner','cmd','hostExec',123,'start','boot')");
  const args=[join(import.meta.dirname,'host-terminal.mjs'),'--assignment','cmd',db.location(),'123',String('one task'.length)];
  // The slot and command are still correct, but an amendment after scheduling
  // must invalidate a child before it can acquire the slot or start the shell.
  assert.throws(()=>execFileSync(process.execPath,[...args.slice(0,-1),'7'],{cwd,input:command+'\n'}),e=>e.status===125);
  assert.equal(db.prepare("SELECT pid FROM host_operation WHERE id='cmd'").get().pid,123);
  execFileSync(process.execPath,['--input-type=module','-e',`
    import {spawn} from 'node:child_process';
    const child=spawn(process.execPath,process.argv.slice(1),{detached:true,stdio:['pipe','ignore','ignore']});
    child.stdin.end(${JSON.stringify(command+'\n')});
    child.unref();
  `,...args],{cwd});
  for(let i=0;i<100 && discoverProgress(db,'owner')[0].commands[0].exitCode===null;i++) await delay(50);
  assert.equal(discoverProgress(db,'owner')[0].commands[0].exitCode,7);
  assert.throws(()=>execFileSync(process.execPath,args,{cwd,input:command+'\n'}),e=>e.status===125);
  assert.equal(readFileSync(join(cwd,'count'),'utf8'),'once\n');
});

test('terminal runs in a read-only checkout and supports cancellation', async () => {
  const cwd = mkdtempSync('/tmp/terminal-test-');
  writeFileSync(join(cwd, '.git'), 'secret');
  try {
    const result = await runTerminal(cwd, 'cat .git; echo hello; touch denied');
    assert.match(result.output, /hello/);
    assert.doesNotMatch(result.output, /secret/);
    assert.notEqual(result.exitCode, 0);
    const limited=await runTerminal(cwd,"test $(id -u) -ne 0 && grep -q '^NoNewPrivs:.*1' /proc/self/status && test ! -e /run/user && test ! -e /mnt/c && test ! -e /home && test ! -e /etc/passwd && ! grep -q eth /proc/net/dev && head -c 9000 /dev/zero");
    assert.equal(limited.exitCode,0);
    assert.equal(limited.truncated,true);
    assert.equal(limited.output.length,8192);
    const scopes=()=>execFileSync('/usr/bin/systemctl',['--user','list-units','atlas-terminal-*.scope','--no-legend','--plain'],{encoding:'utf8'}).match(/atlas-terminal-[a-f0-9-]+[.]scope/g)??[];
    const before=scopes();
    const controller = new AbortController();
    const running = runTerminal(cwd, 'sleep 10 & wait', controller.signal);
    await new Promise(resolve=>setTimeout(resolve,300));
    const active=scopes().filter(unit=>!before.includes(unit));
    controller.abort();
    assert.equal((await running).exitCode, null);
    assert.equal(active.length,1);
    assert.ok(!scopes().includes(active[0]));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
