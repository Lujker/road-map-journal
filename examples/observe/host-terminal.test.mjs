import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runTerminal } from './host-terminal.mjs';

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
