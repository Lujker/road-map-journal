import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { portfolio } from './portfolio.mjs';

test('reads only configured canonical boards and preserves permission distinctions', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'portfolio-'));
  try {
    const dir = join(workspace, 'projects', 'demo', 'board');
    mkdirSync(join(dir, 'cards'), { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ autonomy: { enabled: true, queue: ['A', 'B'] } }));
    const card = (id, status, extra = '') => writeFileSync(join(dir, 'cards', `${id}.md`), `---\nid: ${id}\ntitle: secret text\nstatus: ${status}\n${extra}---\n\n## Log\n- 2026-01-01 [someone] private message\n`);
    card('A', 'ready', 'approved: by=owner scope=implementation\ndepends_on: B\n');
    card('B', 'blocked', 'approved: by=owner scope=implementation+auto\nblocked: private reason\n');
    card('C', 'idea');
    const projects = { demo: {}, missing: {}, escape: {} };
    mkdirSync(join(workspace, 'projects', 'escape'), { recursive: true });
    symlinkSync(dir, join(workspace, 'projects', 'escape', 'board'));
    const result = await portfolio({ workspace, projects });
    assert.deepEqual(result.projects.map(({ state }) => state), ['observed', 'unknown', 'unknown']);
    const observed = result.projects[0];
    assert.equal(observed.queue.items[0].implementation, true);
    assert.equal(observed.queue.items[0].auto, false);
    assert.equal(observed.queue.items[0].eligible, false);
    assert.equal(observed.queue.items[1].auto, true);
    assert.equal(observed.active.items[0].blocked, true);
    assert.equal(observed.ideas.items[0].id, 'C');
    assert.ok(!JSON.stringify(result).includes('private'));
    assert.ok(!JSON.stringify(result).includes('secret'));
    assert.equal((await portfolio({ workspace, projects }, '../demo')).projects[0].state, 'unknown');
    symlinkSync(join(dir,'cards','A.md'),join(dir,'cards','linked.md'));
    assert.equal((await portfolio({workspace,projects},'demo')).projects[0].state,'unknown');
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
