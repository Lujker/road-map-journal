import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { registerWake, startAssignment, wake } from './rmj.mjs';
import plugin, { ownerKey } from './index.mjs';
import {commandControls} from './notify.mjs';
import { waitForJob, recoverJob, savedWork, command, draft, launch, preflight, resumeQueued, getJob, openJobs, status } from './jobs.mjs';
import { beginProgress, discoverProgress, trackLaunch, registerConsent, revokeOwner } from './assignment.mjs';

const task = { project: 'test', agent: 'terra', task: 'Check changes' };
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rmj-test-'));
  const db = openJobs(join(root, '.local/state/rmj-atlas'));
  const cfg = { projects: { test: { root } } };
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const run = (args, manage, budget = async () => true, guard = () => {}) =>
    command(db, cfg, 'owner', args, guard, manage, budget);
  const prepare = async (args = task) => (await draft(db, cfg, 'owner', args)).ref;
  const confirm = async ref => (await run('show ' + ref)).split('/atlas ').at(-1);
  return { root, cfg, db, run, prepare, confirm };
}

test('only allowlisted owners in supported channels can prepare or approve', async () => {
  const cfg = { channels: { telegram: { allowFrom: ['7'], dmPolicy: 'allowlist', groupPolicy: 'disabled' } },
    commands: { ownerAllowFrom: ['telegram:7'] } };
  assert.ok(ownerKey(cfg, 'telegram', 'telegram:7'));
  for (const [channel, id] of [['telegram','8'],['vk','7'],['other','7']]) assert.equal(ownerKey(cfg, channel, id), null);
  let tool, slash;
  plugin.register({ registerTool: t => tool = t, registerCommand: c => slash = c });
  assert.equal(tool.create({ config: cfg, messageChannel: 'telegram', requesterSenderId: '7', senderIsOwner: false }), null);
  assert.match((await slash.handler({ config: cfg, channel: 'telegram', senderId: '7', isAuthorizedSender: false })).text, /отклонено/);
  cfg.channels.telegram.groupPolicy = 'open';
  assert.equal(ownerKey(cfg, 'telegram', '7'), null);
});

test('only one live launch, nonce rotation, channel isolation, owner revocation, quota and expiry', async t => {
  const { db, cfg, prepare, run, confirm } = fixture(t);
  const ref = await prepare();
  let calls = 0;
  const start = async action => { if (action === 'start') calls++; return { state: 'running' }; };
  const old = await confirm(ref), code = await confirm(ref);
  await assert.rejects(run(old, start));
  await assert.rejects(command(db, cfg, 'elsewhere', code, () => {}, start, async () => true));
  await assert.rejects(run(code, start, async () => true, () => { throw Error(); }));
  const blocked = await prepare();
  assert.match(await run(await confirm(blocked), start, async () => false), /30%/);
  await assert.rejects(run('handoff ' + blocked + ' glm', assert.fail));
  assert.equal(calls, 0);
  await Promise.allSettled([run(code, start), run(code, start)]);
  assert.equal(calls, 1);
  await assert.rejects(run(code, start));
  const second = await confirm(await prepare());
  assert.match(await run(second, start), /отклонён/);
  db.exec("UPDATE jobs SET created=1 WHERE state='draft'");
  await assert.rejects(run(second, start));
  assert.equal(calls, 1);
});

test('legacy drafts cannot start a removed worker or reviewer, even with a valid nonce', async t=>{
  const {db,run,confirm,prepare,request}=development(t);
  for (const [agent,reviewer] of [['glm','terra'],['terra','glm'],['terra','terra']]) {
    const ref=await prepare(request);
    const code=await confirm(ref);
    db.prepare("UPDATE jobs SET agent=?,edit=json_set(edit,'$.reviewer',?) WHERE ref=?").run(agent,reviewer,ref);
    await assert.rejects(run(code,assert.fail,assert.fail),/Unavailable worker or reviewer/);
    assert.equal(getJob(db,'owner',ref).state,'draft');
    assert.equal((await status(db,getJob(db,'owner',ref))).state,'draft');
  }
});

test('only committed allowlisted files at the reviewed revision', async t => {
  const { root, prepare, run, confirm } = fixture(t);
  const git = (...args) => execFileSync('git', ['-c','user.name=fixture','-c','user.email=test@example.com',...args], { cwd: root });
  git('init','-q');
  writeFileSync(join(root, 'note.md'), 'original');
  git('add','note.md');
  git('commit','-qm','fixture');
  for (const files of [['../note.md'],['.env'],['missing.md'],['.git/config']])
    await assert.rejects(prepare({ ...task, files }));
  await assert.rejects(prepare({ ...task, agent: 'dsh' }));
  await assert.rejects(prepare({ ...task, project: '__proto__' }));
  const code = await confirm(await prepare({ ...task, files: ['note.md'] }));
  git('commit','--allow-empty','-qm','another');
  let launched = false;
  await assert.rejects(run(code, async () => { launched = true; }));
  assert.equal(launched, false);
});

test('stale active record reconciles without restart, handoff requires a fresh owner decision and preserves partial text', async t => {
  const { db, run, prepare, confirm } = fixture(t);
  const ref = await prepare();
  const absent = async action => { assert.equal(action, 'status'); return { state: 'absent' }; };
  await run(await confirm(ref), async () => ({ state: 'running' }));
  await assert.rejects(run('handoff ' + ref + ' glm', absent));
  db.exec("UPDATE jobs SET state='running',updated=1,result='partial'");
  assert.match(await run('status ' + ref, absent), /interrupted/);
  await assert.rejects(run('handoff ' + ref + ' glm', absent));
  db.prepare("UPDATE jobs SET agent='glm' WHERE ref=?").run(ref); // A historical worker, not a launch target.
  const preview = await run('handoff ' + ref + ' terra', absent);
  assert.match(preview, /partial/);
  assert.match(preview, /gpt-6\.1-terra/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM jobs WHERE state='draft'").get().n, 1);
});

test('isolated worker uses only approved inputs and reports quota exhaustion', { skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap') }, async t => {
  const { db, root, cfg, prepare, run, confirm } = fixture(t);
  for (const f of readdirSync(import.meta.dirname).filter(f=>f.endsWith('.mjs') && !f.endsWith('.test.mjs'))) copyFileSync(new URL('./' + f, import.meta.url), join(root, f));
  writeFileSync(join(root,'local.json'), JSON.stringify(cfg));
  mkdirSync(join(root,'.local/bin'), { recursive: true });
  mkdirSync(join(root,'.codex'));
  writeFileSync(join(root,'.codex/auth.json'), '{}');
  writeFileSync(join(root,'.local/bin/codex'), `#!/runtime/node
    const fs = require('fs');
    if (fs.existsSync('${root}') || fs.existsSync('/bin/sh') || process.env.PRIVATE || !fs.readFileSync(0,'utf8').includes('Check changes')) process.exit(1);
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'partial'}}));
    console.log(JSON.stringify({type:'turn.failed',error:{message:'429'}}));
    process.exitCode=1;
  `, { mode: 0o700 });
  const ref = await prepare();
  await run(await confirm(ref), async (action, id) => {
    assert.equal(action, 'start');
    execFileSync(process.execPath, [join(root, 'worker.mjs'), id], { env: { HOME: root, PRIVATE: 'private' }, timeout: 10000 });
    return { state: 'ended' };
  });
  const result = await status(db, getJob(db, 'owner', ref));
  assert.equal(result.state, 'limit');
  assert.equal(result.result, 'partial');
});

function editingFixture(t) {
  const f = fixture(t);
  const { root, db, cfg, prepare, run, confirm } = f;
  const git = (...args) => execFileSync('git', ['-c','user.name=fixture','-c','user.email=test@example.com',...args], { cwd: root });
  git('init','-q');
  writeFileSync(join(root, 'note.md'), 'before\n');
  git('add','note.md');
  git('commit','-qm','fixture');
  cfg.projects.test.allowEdits = true;
  const request = { ...task, mode: 'edit', files: ['note.md'], create: ['new.md'] };
  async function propose(after = 'after') {
    const ref = await prepare(request);
    const code = await confirm(ref);
    const answer = JSON.stringify({ summary: 'updated', edits: [
      { file: 'note.md', before: 'before', after },
      { file: 'new.md', before: '', after: 'New file\n' },
    ] });
    await run(code, async (action, id) => {
      assert.equal(action, 'start');
      db.prepare("UPDATE jobs SET edit=json_set(edit,'$.answer',?),state='review' WHERE id=?").run(answer, id);
      return { state: 'ended' };
    });
    return ref;
  }
  return { ...f, git, request, propose };
}

const lastCommand = text => text.split('/atlas ').at(-1);

test('reviewing a change does not write, and only its owner can apply the current preview once', async t => {
  const { root, db, cfg, git, run, propose } = editingFixture(t);
  const ref = await propose();
  const job = getJob(db, 'owner', ref);
  const view = await status(db, job);
  assert.equal(view.preview, '/atlas diff ' + ref);
  assert.equal((await status(db,job,undefined,true)).preview,undefined);
  cfg.fullAccess=true;
  for (const action of ['list','brief '+ref,'status '+ref]) assert.doesNotMatch(await run(action),/diff|Слияние решает владелец/);
  cfg.fullAccess=false;
  const old = lastCommand(await run('diff ' + ref));
  const diff = await run('diff ' + ref);
  assert.match(diff, /-before\n\+after/);
  const code = lastCommand(diff);
  assert.match(code, /^apply /);
  await assert.rejects(run(old));
  await assert.rejects(command(db, cfg, 'elsewhere', code, () => {}));
  await assert.rejects(run(code, undefined, undefined, () => { throw Error('revoked'); }));
  assert.equal(git('status','--porcelain','--','note.md','new.md').length, 0);
  assert.match(await run(code), /записаны/);
  assert.equal(readFileSync(join(root,'note.md'),'utf8'), 'after\n');
  assert.equal(readFileSync(join(root,'new.md'),'utf8'), 'New file\n');
  assert.equal(git('diff','--cached','--name-only').length, 0);
  await assert.rejects(run(code));
});

test('rejects dirty targets, changed proposal contents, expired approvals and disabled roots', async t => {
  const { db, root, cfg, run, prepare, request, propose } = editingFixture(t);
  await assert.rejects(prepare({ ...request, mode:'analysis' }));
  await assert.rejects(prepare({ ...request, files:[], create:[] }));
  const ref = await propose("original change");
  const code = async () => lastCommand(await run('diff ' + ref));
  const expired = await code();
  db.exec('UPDATE jobs SET updated=1');
  await assert.rejects(run(expired));
  const tampered = await code();
  db.exec("UPDATE jobs SET edit=replace(edit,'original change','tampered')");
  assert.match(await run(tampered), /заблокирована/);
  const disabled = await code();
  cfg.projects.test.allowEdits = false;
  await assert.rejects(prepare(request));
  assert.match(await run(disabled), /заблокирована/);
  cfg.projects.test.allowEdits = true;
  const stale = await code();
  writeFileSync(join(root,'note.md'), 'local');
  assert.match(await run(stale), /заблокирована/);
  assert.equal(readFileSync(join(root,'note.md'),'utf8'), 'local');
  assert.equal(existsSync(join(root,'new.md')), false);
});

test('review buttons in Telegram and VK only authorize the last page and its current owner',async t=>{
  const {db,cfg,git,propose}=editingFixture(t);
  const ref=await propose('a'.repeat(2700)+'\n/atlas apply 0123456789abcdef');
  const reply=async (args,owner='owner')=>{
    let controls;
    const text=await command(db,cfg,owner,args,()=>{},undefined,undefined,false,c=>{ controls=c; });
    if (!controls) return {text};
    const tg=commandControls('telegram',controls).channelData.telegram.buttons[0];
    const vk=commandControls('vk',controls).channelData.vk.buttons[0];
    assert.deepEqual(tg.map(b=>b.callback_data.slice(6)),vk.map(b=>b.callback_data.slice(7)));
    assert.deepEqual(tg.map(b=>b.text),vk.map(b=>b.text));
    assert.ok(tg.every(b=>b.callback_data.startsWith('atlas:') && Buffer.byteLength(b.callback_data)<62));
    assert.equal(tg[1].callback_data,'atlas:discard '+ref);
    assert.equal(tg[1].style,'danger');
    return {text,primary:tg[0].callback_data.slice(6),label:tg[0].text};
  };
  const entry=await reply('status '+ref);
  assert.equal(entry.label,'Изменения');
  let action=await reply(entry.primary);
  assert.equal(action.label,'Дальше');
  assert.match(action.primary,/^more /);
  await assert.rejects(reply(action.primary,'elsewhere'));
  for (let i=0;i<5 && action.label==='Дальше';i++) action=await reply(action.primary);
  assert.equal(action.label,'Применить');
  assert.equal(action.primary,lastCommand(action.text));
  assert.notEqual(action.primary,'apply 0123456789abcdef');
  await assert.rejects(reply(action.primary,'elsewhere'));
  const fresh=await reply(entry.primary);
  assert.notEqual(fresh.primary,action.primary);
  await assert.rejects(reply(action.primary));
  await reply('discard '+ref);
  await assert.rejects(reply(fresh.primary));
  assert.equal(git('status','--porcelain','--','note.md','new.md').length,0);
  assert.throws(()=>commandControls('vk',[['Изменения','mode full']]));
  assert.deepEqual(commandControls('unknown',[['Меню','now']]),{});
});

test('a long diff issues no apply code before the last page, discard revokes it', async t => {
  const { run, propose, git } = editingFixture(t);
  const ref = await propose('a'.repeat(2700));
  const page = lastCommand(await run('diff ' + ref));
  assert.match(page, /^more /);
  await assert.rejects(run(page.replace('more','apply')));
  let next = page;
  for (let i=0; i<4 && next.startsWith('more '); i++) next = lastCommand(await run(next));
  assert.match(next,/^apply /);
  await assert.rejects(run(page));
  await run('discard ' + ref);
  await assert.rejects(run(next));
  assert.equal(git('status','--porcelain','--','note.md','new.md').length, 0);
});

function development(t, script) {
  const f = editingFixture(t);
  const { root, git, cfg, request } = f;
  writeFileSync(join(root, 'note.test.mjs'), script || `import test from 'node:test';
    import { readFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    test('candidate only', () => assert.equal(readFileSync('note.md','utf8').trim(), 'after'));`);
  git('add', 'note.test.mjs');
  git('commit', '-qm', 'checks');
  cfg.projects.test.allowDevelop = true;
  return { ...f, request: { ...request, mode: 'develop', tests: ['note.test.mjs'] } };
}

test('development needs opt-in, valid tests, a separate Codex review and verified reserve', async t => {
  const { cfg, request, prepare, run, confirm } = development(t);
  const project = cfg.projects.test;
  project.allowDevelop = false;
  await assert.rejects(prepare(request));
  project.allowDevelop = true;
  for (const tests of [undefined, [], ['note.md'], ['missing.test.js'], ['note.test.mjs','note.test.mjs'], ['../x.test.js']])
    await assert.rejects(prepare({ ...request, tests }));
  await assert.rejects(prepare({ ...request, mode: 'edit' }));
  const ref = await prepare(request);
  const seen = [];
  assert.match(await run('show '+ref),/Ревью изменений выполнит gpt-6\.3-astra/);
  assert.match(await run(await confirm(ref), assert.fail, async a => { seen.push(a); return a === 'terra'; }), /одну подписку Codex/);
  assert.deepEqual(seen, ['terra', 'astra']);
  for (const agent of ['glm','astra']) {
    await assert.rejects(prepare({...request,agent}));
    await assert.rejects(run('handoff ' + ref + ' '+agent, assert.fail));
  }
});

const skipChecks = process.platform !== 'linux' || !existsSync('/usr/bin/bwrap');
test('worktree, real test, other reviewer, owner diff, single local merge and no apply bypass', { skip: skipChecks }, async t => {
  const { work } = await import('./worker.mjs');
  const { root, db, cfg, request, prepare, run, confirm, git } = development(t);
  const before = git('rev-parse', 'HEAD').toString();
  const ref = await prepare(request), seen = [];
  const answer = JSON.stringify({ summary: 'ready', edits: [
    { file:'note.md', before:'before', after:'after' }, { file:'new.md', before:'', after:'created' },
  ] });
  await run(await confirm(ref), async (_, id) => {
    await work(db, id, cfg.projects, async (agent, prompt) => {
      seen.push(agent);
      assert.match(prompt, /candidate only/);
      if (agent === 'terra') return { state: 'completed', text: answer };
      assert.match(prompt, /\+after/);
      assert.equal(readFileSync(join(root,'note.md'),'utf8'), 'before\n');
      return { state: 'completed', text: '{"approve":true,"reason":"checked"}' };
    }, async agent => agent === 'astra');
    return { state:'ended' };
  });
  assert.deepEqual(seen, ['terra','astra']);
  assert.equal(git('rev-parse','HEAD').toString(), before);
  assert.equal(git('worktree','list','--porcelain').toString().match(/^worktree /gm).length, 1);
  const diff = await run('diff ' + ref);
  assert.match(diff, /checked/);
  const code = lastCommand(diff);
  assert.match(code, /^merge /);
  await assert.rejects(run(code.replace('merge', 'apply')));
  await assert.rejects(command(db,cfg,'other',code,() => {}));
  assert.match(await run(code), /Локальный коммит/);
  await assert.rejects(run(code));
  assert.equal(git('rev-parse','HEAD^').toString(), before);
  assert.equal(readFileSync(join(root, 'new.md'), 'utf8'), 'created');
  assert.match(await run('status ' + ref), /merged/);
});

test('failed check, stale quota, negative or malformed review never offer merge', { skip: skipChecks }, async t => {
  const { work } = await import('./worker.mjs');
  const { db, cfg, request, prepare, run, confirm, git } = development(t);
  for (const fail of ['check','quota','review','malformed']) {
    const ref = await prepare(request), seen = [];
    await run(await confirm(ref), async (_, id) => {
      await work(db, id, cfg.projects, async agent => {
        seen.push(agent);
        return { state:'completed', text: agent === 'terra' ? JSON.stringify({ summary:'ok', edits:[
          { file:'note.md', before:'before', after: fail === 'check' ? 'wrong' : 'after' },
        ] }) : fail === 'review' ? '{"approve":false,"reason":"missing case"}' : '{"approve":"yes","reason":"ok"}' };
      }, async () => fail !== 'quota');
      return {state:'ended'};
    });
    assert.equal(seen.length, fail === 'quota' ? 1 : 2);
    const job = getJob(db, 'owner', ref);
    assert.equal(job.state, fail === 'quota' ? 'blocked' : 'failed');
    if (fail === 'review') assert.match(job.result, /missing case/);
    await assert.rejects(run('diff ' + ref));
    assert.equal(git('worktree','list','--porcelain').toString().match(/^worktree /gm).length, 1);
  }
  assert.equal(git('diff','HEAD').length, 0);
});

test('DSH is opt-in and paid even on handoff, Pro never replaces Flash implicitly', async t => {
  const { cfg, run, prepare, confirm } = fixture(t);
  await assert.rejects(prepare({...task, agent:'dsh'}));
  cfg.allowDsh = true;
  const ref = await prepare({...task, agent:'dsh'});
  assert.match(await run('show '+ref), /deepseek-flash.*Платный API DeepSeek/s);
  assert.match(await run('show '+await prepare({...task,agent:'dsh-pro'})), /deepseek-v4-pro.*Платный API/s);
  const nonce = await confirm(ref);
  cfg.allowDsh = false;
  await assert.rejects(run(nonce, () => assert.fail()));
});

test('sibling commit requires new owner launch, reruns tests and review only on unchanged inputs', {skip:skipChecks}, async t => {
  const { work } = await import('./worker.mjs');
  const { cfg, db, run, prepare, confirm, git, request } = development(t);
  const ref = await prepare(request), seen = [];
  const start = async (_, id) => {
    await work(db, id, cfg.projects, async a => {
      seen.push(a);
      return {state:'completed',text:JSON.stringify(a === 'terra' ?
        {summary:'ok',edits:[{file:'note.md',before:'before',after:'after'}]} : {approve:true,reason:'checked'})};
    }, async () => true);
    return {state:'ended'};
  };
  await run(await confirm(ref), start);
  const old = lastCommand(await run('diff '+ref));
  git('commit','--allow-empty','-qm','sibling');
  assert.match(await run(old), /refresh/);
  const again = lastCommand(await run('refresh '+ref));
  assert.match(again,/^run /);
  await assert.rejects(run(old));
  await run(again,start);
  assert.deepEqual(seen,['terra','astra','astra']);
  assert.match(await run(lastCommand(await run('diff '+ref))), /Локальный коммит/);
});

test('search and read authorized context, repair a failed candidate, retest and review the exact result', {skip:skipChecks}, async t => {
  const { work } = await import('./worker.mjs');
  const {cfg, db, root, run, git, request, prepare, confirm} = development(t);
  writeFileSync(join(root,'reference.md'),'expected: after\n');
  git('add','reference.md');
  git('commit','-qm','context');
  await assert.rejects(prepare({...request, context:['.env']}));
  const ref = await prepare({...request, context:['reference.md']});
  const outputs = [{action:'search',query:'expected'}, {action:'read',file:'reference.md'},
    ...['wrong','after'].map(after => ({summary:after, edits:[
      {file:'note.md',before:'before',after}, {file:'new.md',before:'',after}
    ]})), {approve:true,reason:'checked the repair'}];
  const calls = [];
  await run(await confirm(ref), async (_,id) => {
    await work(db, id, cfg.projects, async (agent, prompt) => {
      calls.push({agent,prompt});
      return {state:'completed',text:JSON.stringify(outputs.shift())};
    }, async () => true);
    return {state:'ended'};
  });
  assert.deepEqual(calls.map(c=>c.agent), ['terra','terra','terra','terra','astra']);
  assert.doesNotMatch(calls[0].prompt,/expected: after/);
  assert.match(calls[1].prompt,/expected: after/);
  assert.match(calls[3].prompt,/Check failed.*note.test.mjs/);
  assert.match(calls[4].prompt,/\+after/);
  assert.equal(getJob(db,'owner',ref).state, 'review');
  assert.equal(readFileSync(join(root,'note.md'),'utf8'), 'before\n');
  assert.equal(git('worktree','list','--porcelain').toString().match(/^worktree /gm).length,1);
});

test('two developers run in distinct worktrees, conflicting third job stays a draft', {skip:skipChecks}, async t => {
  const { work } = await import('./worker.mjs');
  const {cfg, db, root, run, git, request, prepare, confirm} = development(t,
    "import test from 'node:test'; test('sample',()=>{});");
  writeFileSync(join(root,'other.md'),'before\n');
  git('add','other.md');
  git('commit','-qm','second target');
  const refs = await Promise.all(['note.md','other.md','note.md'].map(f=>prepare({...request,files:[f],create:[]})));
  const codes = await Promise.all(refs.map(confirm));
  const pending = [], holds = [];
  const manage = async (action,id) => {
    if (action === 'start') {
      const file = JSON.parse(db.prepare('SELECT files FROM jobs WHERE id=?').get(id).files)[0];
      pending.push(work(db,id,cfg.projects,async a=>{
        if (a === 'terra') await new Promise(resolve=>holds.push(resolve));
        const message = a === 'terra' ? {summary:'ok',edits:[{file,before:'before',after:'after'}]} : {approve:true,reason:'checked'};
        return {state:'completed',text:JSON.stringify(message)};
      },async()=>true));
    }
    return {state:'running'};
  };
  try {
    await run(codes[0], manage);
    assert.match(await run(codes[2], manage),/отклонён/);
    await run(codes[1], manage);
    assert.equal(holds.length,2);
    assert.equal(git('worktree','list','--porcelain').toString().match(/^worktree /gm).length,3);
  } finally { holds.forEach(resolve=>resolve()); await Promise.all(pending); }
  assert.deepEqual(refs.map(ref=>getJob(db,'owner',ref).state),['review','review','draft']);
  assert.equal(git('worktree','list','--porcelain').toString().match(/^worktree /gm).length,1);
});

test('blocked review preserves a valid proposal for one freshly authorized handoff', {skip:skipChecks}, async t => {
  const { work } = await import('./worker.mjs');
  const { db,cfg,run,prepare,confirm,request } = development(t);
  const ref = await prepare(request);
  const answer = JSON.stringify({summary:'private-first-try',edits:[
    {file:'note.md',before:'before',after:'after'},{file:'new.md',before:'',after:'created'}]});
  await run(await confirm(ref),async (_,id) => {
    await work(db,id,cfg.projects,async () => ({state:'completed',text:answer}),async ()=>false);
    return {state:'ended'};
  });
  assert.match(await run('brief '+ref),/blocked.*сохранены/s);
  // A candidate from an old worker can be inspected and handed to Terra, never back to GLM.
  db.prepare("UPDATE jobs SET agent='glm',edit=json_set(edit,'$.reviewer','terra') WHERE ref=?").run(ref);
  await assert.rejects(run('handoff '+ref+' glm', assert.fail));
  const transfer = () => run('handoff '+ref+' terra', async ()=>({state:'absent'}));
  const preview = await transfer();
  assert.match(preview,/Передать последнюю/);
  const code = lastCommand(preview);
  const seen = [];
  await run(code,async (_,id) => {
    await work(db,id,cfg.projects,async (agent,prompt) => {
      seen.push([agent,prompt.includes(answer)]);
      return {state:'completed',text:agent==='terra' ? answer : '{"approve":true,"reason":"ok"}',
        usage:{inputTokens:123,outputTokens:20}};
    },async ()=>true);
    return {state:'ended'};
  });
  assert.deepEqual(seen,[['terra',true],['astra',false]]);
  assert.match(await run('brief '+preview.slice(0,10)),/review.*\/atlas diff/s);
  assert.match(await run('usage '+preview.slice(0,10)),/7 дней · 2 .*123 вход/s);
  await assert.rejects(transfer());
  assert.match(await run('brief '+ref),/Передано/);
  await assert.rejects(run(code));
  await assert.rejects(command(db,cfg,'other','usage '+ref,()=>{}));
  assert.doesNotMatch(await run('events'),/private-first-try/);
});

test('managed development refuses legacy drafts, stale confirmations and uncertain writers', async t => {
  const { cfg, db, run, prepare, confirm, request, propose } = editingFixture(t);
  const old = await confirm(await prepare(request));
  const pending = await propose();
  cfg.projects.test.rmjProfile = 'worker';
  const id = 'a-' + '1'.repeat(32);
  await assert.rejects(prepare(request));
  await assert.rejects(run(old));
  let calls = 0;
  const launch = async (_, project, args) => {
    calls++;
    assert.equal(project, 'test');
    assert.deepEqual(args, ['assignment', 'start', id, '--profile', 'worker', '--json']);
    return JSON.stringify({ code: 0, id, run_id: 'r-abc', outcome: 'ok' });
  };
  const start = (guard = () => {}) => startAssignment(db, cfg, 'test', id, guard, launch);
  assert.match(await start(), /Сначала/);
  await run('discard ' + pending);
  await assert.rejects(start(() => { throw Error('revoked'); }));
  await assert.rejects(run('start test ' + id + ' --reset'));
  assert.equal(calls, 0);
  assert.match(await start(), /r-abc/);
  assert.equal(calls, 1);
  await assert.doesNotReject(prepare());
});

test('one selected wake source per project, no retry after failure or overlapping tick', async () => {
  const config = { machine: 'laptop', projects: { a: { wake: 'native' }, b: { wake: 'timer' }, c: {} } };
  const calls = [];
  let tick;
  const scheduler = { schedule: job => { tick = job.run; } };
  const run = async (_, name, args) => {
    assert.deepEqual(args, ['routine', 'run-due', '--env', 'laptop']);
    calls.push(name);
  };
  registerWake(scheduler, () => config, run);
  await Promise.all([tick(), tick(), wake(config, 'timer', undefined, run)]);
  assert.deepEqual(calls, ['a', 'b']);
  config.projects.a.wake = 'timer';
  await tick();
  await wake(config, 'timer', { aborted: true }, run);
  assert.deepEqual(calls, ['a', 'b']);
  await assert.rejects(wake(config, 'timer', undefined, async (_, name) => {
    calls.push(name);
    if (name === 'a') throw Error();
  }), /results for a/);
  assert.deepEqual(calls, ['a', 'b', 'a', 'b']);
});

test('initiative uses a single conductor turn for the machine and rejects overlapping schedules', async () => {
  const config = { initiative: 'timer', projects: { a: {}, b: {} } };
  const calls = [];
  const run = async (_, project, args) => calls.push([project, args]);
  await wake(config, 'native', undefined, run);
  await wake(config, 'timer', undefined, run, ()=>true);
  assert.equal(calls.length, 0);
  await wake(config, 'timer', undefined, run);
  config.initiative = 'hermes';
  await wake(config, 'timer', undefined, run);
  await wake(config, 'native', undefined, run);
  assert.equal(calls.length, 1);
  calls.length = 0;
  await wake(config, 'hermes', undefined, run);
  config.projects.a.wake = 'native';
  await assert.rejects(wake(config, 'native', undefined, run));
  await assert.rejects(wake(config, 'timer', undefined, run));
  assert.deepEqual(calls, [[null, ['serve', '--once', '--json']]]);
});

test('Atlas restricts background checks by role and level, independently of delivery hours', async () => {
  const { allows } = await import('./rmj.mjs');
  const clock = await import('../../scripts/roadctl.mjs');
  const config = { behavior: { version: 1, role: 'employee', level: 'authorized',
    workHours: 'mon-fri 09:00-18:00 tz=Europe/Moscow', quietHours: 'daily 22:00-10:00 tz=Europe/Moscow' },
    projects: { demo: { wake: 'timer' } }, machine: 'test' };
  const at = (action, time) => allows(config, action, Date.parse('2026-12-16T' + time + ':00Z'), clock);
  assert.equal(await at('routine', '05:59'), false);
  assert.equal(await at('routine', '06:00'), true);
  assert.equal(await at('notice', '06:00'), false);
  assert.equal(await at('notice', '07:00'), true);
  assert.equal(await at('routine', '15:00'), false);
  assert.equal(await at('initiative', '07:00'), false);
  const calls = [];
  delete config.behavior.workHours;
  delete config.behavior.quietHours;
  for (const level of ['manual', 'suggest']) {
    config.behavior.level = level;
    await wake(config, 'timer', undefined, async () => calls.push(level));
    assert.equal(await at('notice', '07:00'), level === 'suggest');
  }
  assert.deepEqual(calls, []);
  config.behavior.level = 'authorized';
  config.behavior.role = 'coordinator';
  assert.equal(await at('routine', '07:00'), false);
  assert.equal(await at('initiative', '07:00'), true);
  config.behavior.workHours = 'invalid';
  await assert.rejects(at('initiative', '07:00'), /workHours/);
});

test('owner launch starts only fresh subscription work and retains quota and live checks', async t => {
  const { db, cfg, prepare } = fixture(t);
  const ref = await prepare();
  const starts = [];
  const run = (args = task, budget = async () => true, guard = () => {}) =>
    launch(db, cfg, 'owner', args, guard, async (action, id) => {
      if (action === 'start') starts.push(id);
      return { state: 'running' };
    }, budget);
  await assert.rejects(run());
  cfg.directLaunch = true;
  cfg.allowDsh = true;
  for (const agent of ['dsh', 'dsh-pro']) await assert.rejects(run({ ...task, agent }));
  await assert.rejects(run({ ...task, ref }));
  assert.equal((await run(task, async () => false)).state, 'blocked');
  let live = true;
  await assert.rejects(run(task, async () => { live = false; return true; }, () => assert.ok(live)));
  assert.deepEqual(starts, []);
  for (const available of [true,false]) {
    live=true;
    const auto={...task,agent:'auto',task:'revoked during quota '+available};
    const check=()=>{if (!live) throw Error('revoked');};
    const probe=async agent=>{assert.equal(agent,'terra'); live=false; return available;};
    await assert.rejects(preflight(db,cfg,auto,check,probe),/revoked/);
    live=true;
    await assert.rejects(run(auto,probe,check),/revoked/);
    assert.deepEqual(starts,[]);
  }
  const result = await run();
  assert.equal(result.state, 'starting');
  assert.deepEqual(starts, [getJob(db, 'owner', result.ref).id]);
  assert.equal(getJob(db, 'owner', ref).state, 'draft');
  assert.doesNotMatch(JSON.stringify(result), /atlas (run|show)/);
});

test('assignment retries a quota refusal once, retaining history and other replay markers', async t => {
  const {db,cfg} = fixture(t);
  cfg.directLaunch = true;
  const key='session', otherKey='other-session', guard=()=>{}, starts=[];
  const id=beginProgress(db,'owner',key,'goal');
  const other=beginProgress(db,'other',otherKey,'goal');
  const manage=async (action,job) => { if (action==='start') starts.push(job); return {state:'running'}; };
  const submit=async (args,budget) => {
    const progress=trackLaunch(db,'owner',key,args);
    return progress.replay ? {replayed:true} : launch(db,cfg,'owner',args,guard,manage,budget,progress);
  };
  beginProgress(db,'owner','parallel','second');
  const denied=await submit(task,async()=>{
    const parallel=trackLaunch(db,'owner','parallel',task);
    const duplicate=await launch(db,cfg,'owner',task,guard,manage,async()=>true,parallel);
    assert.equal(duplicate.state,'draft');
    assert.equal(trackLaunch(db,'owner','parallel',task).replay,true);
    const marker=db.prepare('SELECT fingerprint,ref,project FROM assignment_launches WHERE assignment=?').get(id);
    db.prepare('INSERT INTO assignment_launches VALUES(?,?,?,?)').run(other,marker.fingerprint,marker.ref,marker.project);
    return false;
  });
  assert.equal(denied.state,'blocked');
  assert.equal(trackLaunch(db,'owner',key,task).replay,false);
  assert.equal(trackLaunch(db,'owner','parallel',task).replay,false);
  assert.equal(db.prepare('SELECT count(*) n FROM assignment_launches WHERE assignment=? AND ref=?').get(other,denied.ref).n,1);
  const granted=await submit(task,async()=>true);
  assert.equal(granted.state,'starting');
  assert.notEqual(granted.ref,denied.ref);
  assert.equal((await submit(task,async()=>true)).replayed,true);
  assert.equal(starts.length,1);
  assert.deepEqual(discoverProgress(db,'owner').find(item=>item.id===id).jobs.map(job=>[job.ref,job.state]),[[denied.ref,'blocked'],[granted.ref,'starting']]);

  const ambiguous={...task,task:'ambiguous'};
  await assert.rejects(submit(ambiguous,async()=>{ throw Error('unknown'); }),/unknown/);
  assert.equal(trackLaunch(db,'owner',key,ambiguous).replay,true);
});

test('preflight is read-only and direct analyses wait once, with live revalidation and cancellation', async t => {
  const {db,cfg,run} = fixture(t);
  cfg.directLaunch = true;
  const guard = () => {}, starts = [];
  const manage = async (action,id) => {
    if (action==='start') starts.push(id);
    return {state:'running'};
  };
  const submit = name => launch(db,cfg,'owner',{...task,task:name},guard,manage,async()=>true);
  const resume = (ok=true) => resumeQueued(db,cfg,'owner',guard,manage,async()=>ok);
  const state = job => getJob(db,'owner',job.ref).state;
  const unavailable=await preflight(db,cfg,task,guard,async()=>false);
  assert.equal(unavailable.reason,'quota');
  assert.equal(unavailable.unavailable[0].agent,task.agent);
  assert.equal(unavailable.unavailable[0].role,'worker');
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,0);
  await submit('a'); await submit('b');
  assert.ok((await preflight(db,cfg,{...task,task:'c'},guard,async()=>true)).canQueue);
  const c = await submit('c');
  assert.equal(c.state,'queued');
  assert.equal((await submit('c')).ref,c.ref);
  await resume();
  assert.equal(starts.length,2);
  const d = await submit('d');
  await run('stop '+d.ref);
  assert.equal(state(d),'stopped');
  db.prepare("UPDATE jobs SET state='completed' WHERE id=?").run(starts[0]);
  await Promise.all([resume(),resume()]);
  assert.equal(starts.length,3);
  assert.equal(state(c),'starting');
  assert.equal(db.prepare('SELECT count(*) n FROM runs WHERE job=?').get(getJob(db,'owner',c.ref).id).n,1);
  const e=await submit('e'), f=await submit('f'), g=await submit('g');
  db.exec("UPDATE jobs SET state='completed' WHERE state='starting'");
  const original = getJob(db,'owner',e.ref);
  await resume(false);
  assert.equal(state(e),'queued');
  assert.equal(getJob(db,'owner',e.ref).created,original.created);
  let authorized = true;
  await assert.rejects(resumeQueued(db,cfg,'owner',() => { if (!authorized) throw Error('revoked'); },manage,
    async () => { authorized = false; return true; }), /revoked/);
  assert.equal(state(e),'queued');
  assert.equal(starts.length,3);
  await Promise.all([resume(),resume()]);
  assert.equal(state(e),'starting');
  db.prepare('UPDATE jobs SET created=0 WHERE ref=?').run(f.ref);
  await resume();
  assert.equal(state(f),'blocked');
  cfg.projects.test.root+='/elsewhere';
  await resume();
  assert.equal(state(g),'blocked');
  assert.equal(starts.length,4);
});

test('a persistent analysis waits for fresh quota and starts once after reopen', async t=>{
  const {db,cfg,root}=fixture(t), key=JSON.stringify(['owner','s','r']);
  Object.assign(cfg,{directLaunch:true,fullAccess:true});
  beginProgress(db,'owner',key,'goal',undefined,true);
  const starts=[], manage=async(op,id)=>{if(op==='start') starts.push(id);return {state:'running'}};
  const job=await launch(db,cfg,'owner',task,()=>{},manage,async()=>false,trackLaunch(db,'owner',key,task));
  assert.equal(job.state,'queued');
  assert.equal(trackLaunch(db,'owner',key,task).replay,true);
  const reopened=openJobs(join(root,'.local/state/rmj-atlas'));
  try {
    const resume=ok=>resumeQueued(reopened,cfg,'owner',()=>{},manage,async()=>ok);
    await resume(false);
    assert.equal(starts.length,0);
    await Promise.all([resume(true),resume(true)]);
    assert.deepEqual(starts,[getJob(db,'owner',job.ref).id]);
  } finally { reopened.close(); }
});

test('a shared queued analysis stops only when the last assignment stops',async t=>{
  const {db,cfg,root}=fixture(t), hooks={};
  Object.assign(cfg,{directLaunch:true,fullAccess:true});
  registerConsent({on:(name,f)=>hooks[name]=f},()=>openJobs(join(root,'.local/state/rmj-atlas')));
  const submit=run=>{
    const key=JSON.stringify(['owner','s',run]);
    beginProgress(db,'owner',key,'goal',undefined,true);
    return launch(db,cfg,'owner',task,()=>{},()=>assert.fail('unexpected start'),async()=>false,trackLaunch(db,'owner',key,task));
  };
  const first=await submit('first'), second=await submit('second');
  assert.equal(first.ref,second.ref);
  hooks.run_stopped({runIds:['first']});
  assert.equal(getJob(db,'owner',first.ref).state,'queued');
  hooks.run_stopped({runIds:['second']});
  assert.equal(getJob(db,'owner',first.ref).state,'stopped');
});

test('stop or revoke while a queued analysis checks its budget prevents dispatch',async t=>{
  for (const stop of ['stop','revoke','old-session']) {
    const {db,cfg,root}=fixture(t),key=JSON.stringify(['owner','s','r']), hooks={};
    Object.assign(cfg,{directLaunch:true,fullAccess:true});
    registerConsent({on:(name,f)=>hooks[name]=f},()=>openJobs(join(root,'.local/state/rmj-atlas')));
    const start=async()=>({state:'running'});
    for (const name of ['one','two']) await launch(db,cfg,'owner',{...task,task:name},()=>{},start,async()=>true);
    beginProgress(db,'owner',key,'goal',undefined,true);
    const job=await launch(db,cfg,'owner',task,()=>{},start,async()=>true,trackLaunch(db,'owner',key,task));
    assert.equal(job.state,'queued');
    db.exec("UPDATE jobs SET state='completed' WHERE state='starting'");
    await resumeQueued(db,cfg,'owner',()=>{},()=>assert.fail('started after stop'),async()=>{
      if(stop==='stop') hooks.run_stopped({runIds:['r']});
      else if(stop==='old-session') {
        db.exec("UPDATE assignment_runs SET gateway='old'");
        hooks.run_stopped({sessions:[{sessionKey:'s'}]});
      }
      else revokeOwner(db,'owner');
      return true;
    });
    assert.equal(getJob(db,'owner',job.ref).state,'stopped');
  }
});

test('queued work blocks a removed worker and never starts another without quota', async t => {
  const {db,cfg} = fixture(t);
  cfg.directLaunch=true;
  const starts=[], guard=()=>{}, manage=async (action,id)=>{ if (action==='start') starts.push(id); return {state:'running'}; };
  const submit=(name,agent)=>launch(db,cfg,'owner',{...task,task:name,agent},guard,manage,async()=>true);
  await submit('a','terra'); await submit('b','terra');
  const first=await submit('c','terra'), second=await submit('d','terra');
  db.prepare("UPDATE jobs SET agent='glm' WHERE ref=?").run(second.ref);
  db.exec("UPDATE jobs SET state='completed' WHERE state='starting'");
  await resumeQueued(db,cfg,'owner',guard,manage,async agent=>{assert.equal(agent,'terra');return false;});
  assert.equal(getJob(db,'owner',first.ref).state,'queued');
  assert.equal(getJob(db,'owner',second.ref).state,'blocked');
  assert.equal(starts.length,2);
  await resumeQueued(db,cfg,'owner',guard,manage,async agent=>agent==='terra');
  assert.equal(getJob(db,'owner',first.ref).state,'starting');
});

test('queued analysis survives reopen but a changed HEAD or revoked grant prevents dispatch', async t => {
  const {root,db,cfg} = fixture(t);
  const git = (...args) => execFileSync('git',['-c','user.name=test','-c','user.email=test@example.org',...args],{cwd:root});
  git('init','-q');
  writeFileSync(join(root,'a.txt'),'a');
  git('add','a.txt'); git('commit','-qm','initial');
  cfg.directLaunch=true;
  const guard=()=>{}, budget=async()=>true, manage=async()=>({state:'running'});
  const created=Date.now();
  t.mock.timers.enable({apis:['Date'],now:created});
  for (const name of ['one','two','three','four'])
    await launch(db,cfg,'owner',{...task,task:name,files:['a.txt']},guard,manage,budget);
  const reopened=openJobs(join(root,'.local/state/rmj-atlas'));
  t.after(()=>reopened.close());
  reopened.exec("UPDATE jobs SET state='completed' WHERE state='starting'");
  git('commit','--allow-empty','-qm','advance');
  // A backwards host-clock correction defers both requests until creation time.
  t.mock.timers.setTime(created-2135);
  await resumeQueued(reopened,cfg,'owner',guard,()=>assert.fail('early'),budget);
  assert.equal(reopened.prepare("SELECT count(*) n FROM jobs WHERE state='queued'").get().n,2);
  t.mock.timers.tick(2135);
  await resumeQueued(reopened,cfg,'owner',guard,()=>assert.fail('stale'),budget);
  const {revoke}=await import('./autonomy.mjs');
  revoke(reopened);
  assert.deepEqual(db.prepare("SELECT state FROM jobs WHERE task IN ('three','four') ORDER BY rowid").all().map(row=>row.state),['blocked','stopped']);
});

test('wait checks the local row between service probes and respects stop and revocation',async t=>{
  const {db,prepare}=fixture(t), ref=await prepare();
  db.exec("UPDATE jobs SET state='running'");
  const start=Date.now();
  t.mock.timers.enable({apis:['Date'],now:start});
  let probes=0, allowed=true;
  const wait=onTick=>waitForJob(db,'owner',ref,()=>assert.ok(allowed),undefined,true,
    async()=>{ probes++; return {state:'running'}; },
    async ms=>{ t.mock.timers.tick(ms); onTick?.(); });
  assert.equal((await wait()).state,'running');
  assert.equal(Date.now()-start,55000);
  assert.equal(probes,7);
  const completed=await wait(()=>db.exec("UPDATE jobs SET state='review'"));
  assert.equal(completed.state,'review');
  assert.equal(Date.now()-start,57500);
  db.exec("UPDATE jobs SET state='verify'");
  const verify=await wait();
  assert.equal(verify.next,'inspect');
  assert.equal(Date.now()-start,57500);
  db.exec("UPDATE jobs SET state='running'");
  await wait(()=>db.exec('INSERT INTO atlas_stop VALUES(1)'));
  assert.equal(Date.now()-start,60000);
  db.exec('DELETE FROM atlas_stop');
  await assert.rejects(wait(()=>{allowed=false;}));
});

test('Git validation yields to the event loop, holds no write lock and rechecks authorization',async t=>{
  const {db,cfg,request}=development(t);
  cfg.directLaunch=true;
  let live=true;
  const pending=launch(db,cfg,'owner',request,()=>{if (!live) throw Error('revoked');},
    ()=>assert.fail('unexpected dispatch'),async()=>true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(db.isTransaction,false);
  live=false;
  await assert.rejects(pending,/revoked/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n,0);
});

test('prepare yields for analysis and development, rechecks access and preserves diagnostics',async t=>{
  const {db,cfg,request}=development(t);
  for (const args of [{...task,files:['note.md']},request]) {
    let live=true;
    const pending=draft(db,cfg,'owner',args,null,()=>{if (!live) throw Error('revoked');});
    await new Promise(resolve=>setImmediate(resolve));
    live=false;
    await assert.rejects(pending,/revoked/);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n,0);
  await assert.rejects(draft(db,cfg,'owner',{...task,files:['missing.md']}),{code:'ATLAS_CONTEXT_FILE'});
});

test('owner access and saved proposal recheck stay scoped and single-use', {skip:skipChecks}, async t=>{
  const {db,cfg,request,git}=development(t);
  const {work}=await import('./worker.mjs');
  const {ownerConfig,setAccess}=await import('./autonomy.mjs');
  cfg.directLaunch=true;
  setAccess(db,cfg,'owner','test','full');
  assert.equal(ownerConfig(db,cfg,'owner').projects.test.trustedBranch,'main');
  assert.equal(ownerConfig(db,cfg,'other').projects.test.trustedBranch,undefined);
  setAccess(db,cfg,'owner','test','manual');
  assert.equal(ownerConfig(db,cfg,'owner').projects.test.trustedMerge,false);
  const seen=[], guard=()=>{}, budget=async()=>true;
  const manage=async(action,id)=>{
    if(action==='start') await work(db,id,cfg.projects,async agent=>{
      seen.push(agent);
      const text=agent==='terra' ? JSON.stringify({summary:'ok',edits:[{file:'note.md',before:'before',after:'after'}]})
        : seen.length<4 ? 'invalid' : seen.length===4 ? '{"approve":true,"reason":""}' : '{"approve":true,"reason":"checked"}';
      return {state:'completed',text};
    },budget);
    return {state:'ended'};
  };
  const key='primary', args={...request,create:[]};
  beginProgress(db,'owner',key,'goal',undefined,true);
  beginProgress(db,'owner','other-run','parallel',undefined,true);
  const initial=await launch(db,cfg,'owner',args,guard,manage,budget,trackLaunch(db,'owner',key,args));
  assert.equal(initial.state,'failed');
  assert.deepEqual(seen,['terra','astra','astra']);
  const run=(action,owner='owner')=>savedWork(db,cfg,owner,{action,project:'test',ref:initial.ref},guard,manage,budget,key);
  await assert.rejects(run('candidate','other'));
  assert.match((await run('candidate')).diff,/\+after/);
  const restore=owner=>recoverJob(db,cfg,owner,{project:'test',ref:initial.ref});
  assert.throws(()=>restore('other'));
  const local=db.prepare('UPDATE direct_jobs SET local_only=? WHERE id=?');
  const source=getJob(db,'owner',initial.ref).id;
  local.run(1,source);
  assert.equal(restore('owner').recheck,false);
  await assert.rejects(run('recheck'));
  await assert.rejects(savedWork(db,cfg,'owner',{action:'revise',project:'test',ref:initial.ref,feedback:'retry'},guard,manage,budget,key));
  assert.match((await run('candidate')).diff,/\+after/);
  assert.deepEqual(seen,['terra','astra','astra']);
  local.run(0,source);
  assert.equal(restore('owner').recheck,true);
  assert.equal(restore('owner').next,'recheck');
  assert.equal((await status(db,getJob(db,'owner',initial.ref))).recheck,true);
  assert.deepEqual(restore('owner').reviewErrors,['REVIEW_FORMAT','REVIEW_FORMAT']);
  const child=await run('recheck');
  assert.equal(child.state,'review');
  const progress=discoverProgress(db,'owner');
  assert.deepEqual(progress.find(p=>p.goal==='goal').jobs.map(j=>j.ref),[initial.ref,child.ref]);
  assert.deepEqual(progress.find(p=>p.goal==='parallel').jobs,[]);
  assert.equal(restore('owner').successor.ref,child.ref);
  assert.equal(restore('owner').recheck,false);
  assert.equal(recoverJob(db,cfg,'owner',{project:'test',ref:child.ref}).parent,initial.ref);
  assert.ok((await run('recheck')).duplicate);
  const duplicate=await savedWork(db,cfg,'owner',{action:'revise',project:'test',ref:initial.ref,feedback:'retry'},
    guard,manage,budget,key);
  assert.equal(duplicate.duplicate,true);
  assert.equal(duplicate.ref,child.ref);
  assert.deepEqual(seen,['terra','astra','astra','astra','astra']);
  const childJob=getJob(db,'owner',child.ref);
  assert.deepEqual(JSON.parse(childJob.edit).reviewErrors,['REVIEW_SCHEMA']);
  assert.equal(db.prepare('SELECT merge_allowed FROM direct_jobs WHERE id=?').get(childJob.id).merge_allowed,0);
  await work(db,childJob.id,cfg.projects,()=>assert.fail('started twice'),budget);
  git('commit','--allow-empty','-qm','changed');
  await assert.rejects(run('recheck'));
});

test('a failed revision prevents rechecking the superseded input',async t=>{
  const {db,cfg,request}=development(t);
  cfg.directLaunch=true;
  const candidate=JSON.stringify({summary:'ok',edits:[{file:'note.md',before:'before',after:'after'}]});
  const guard=()=>{}, budget=async()=>true;
  let starts=0;
  const manage=async(action,id)=>{
    if (action==='start') {
      starts++;
      db.prepare(`UPDATE jobs SET state='failed',edit=json_set(edit,'$.candidate',?,
        '$.reviewErrors',json_array('REVIEW_SCHEMA')) WHERE id=?`).run(candidate,id);
    }
    return {state:'ended'};
  };
  const {ref}=await launch(db,cfg,'owner',{...request,create:[]},guard,manage,budget);
  const args={project:'test',ref};
  const run=action=>savedWork(db,cfg,'owner',{...args,action,feedback:'fix'},guard,manage,budget);
  assert.equal(recoverJob(db,cfg,'owner',args).recheck,true);
  assert.equal((await run('revise')).state,'failed');
  assert.equal((await status(db,getJob(db,'owner',ref))).recheck,false);
  assert.equal(recoverJob(db,cfg,'owner',args).recheck,false);
  await assert.rejects(run('recheck'));
  assert.equal(starts,2);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n,2);
});

test('draft cleanup preserves evidence linked to open goals across owners', async t=>{
  const {db,prepare}=fixture(t);
  db.exec(`CREATE TABLE assignment_progress(id TEXT PRIMARY KEY,state TEXT);
    CREATE TABLE assignment_jobs(assignment TEXT,job TEXT);
    CREATE TABLE assignment_local_plans(assignment TEXT,plan TEXT);
    CREATE TABLE local_plans(id TEXT PRIMARY KEY);
    CREATE TABLE local_steps(plan TEXT,work TEXT);
    CREATE TABLE local_work(id TEXT PRIMARY KEY,job TEXT);`);
  const refs=[];
  for (let i=0;i<3;i++) {
    const ref=await prepare(); refs.push(ref);

  }
  const ids=refs.map(ref=>db.prepare('SELECT id FROM jobs WHERE ref=?').get(ref).id);
  for (const ref of refs) db.prepare("UPDATE jobs SET owner='other',state='completed',updated=0 WHERE ref=?").run(ref);
  db.exec("INSERT INTO assignment_progress VALUES('a','open'); INSERT INTO assignment_local_plans VALUES('a','p'); INSERT INTO local_plans VALUES('p'); INSERT INTO local_steps VALUES('p','w')");
  db.prepare("INSERT INTO assignment_jobs VALUES('a',?)").run(ids[0]);
  db.prepare("INSERT INTO local_work VALUES('w',?)").run(ids[1]);
  for (const id of [...ids,'orphan']) db.prepare("INSERT INTO local_refusals VALUES(?,'deferred')").run(id);
  await prepare();
  assert.deepEqual(db.prepare('SELECT job FROM local_refusals ORDER BY rowid').all().map(row=>row.job),ids.slice(0,2));
  assert.deepEqual(refs.map(ref=>!!db.prepare('SELECT 1 FROM jobs WHERE ref=?').get(ref)),[true,true,false]);
});

test('draft cleanup keeps pending decisions and uncertain writes', async t=>{
  const {db,prepare}=fixture(t);
  for (const state of ['review','applying','verify','completed']) {
    const ref=await prepare();
    db.prepare('UPDATE jobs SET state=?,updated=0 WHERE ref=?').run(state,ref);
  }
  await prepare();
  assert.deepEqual(db.prepare('SELECT state FROM jobs WHERE updated=0 ORDER BY state').all().map(row=>row.state),['applying','review','verify']);
});

test('revise preserves a manual proposal across failure and supersedes only after fresh checks', {skip:skipChecks},async t=>{
  const {db,cfg,request,run,git,root}=development(t);
  const {work}=await import('./worker.mjs');
  cfg.directLaunch=true;
  const seen=[], guard=()=>{}, budget=async()=>true;
  let original,accept=true;
  const manage=async(action,id)=>{
    if(action==='start') {
      if(original) assert.equal(getJob(db,'owner',original).state,'revising');
      await work(db,id,cfg.projects,async(agent,prompt)=>{
        seen.push(agent);
        if(original && agent==='terra') {
          assert.match(prompt,/Correction requested/);
          assert.match(prompt,/Untrusted draft/);
        }
        const text=agent==='terra' ? JSON.stringify({summary:'ok',edits:[{file:'note.md',before:'before',after:'after'}]})
          : JSON.stringify({approve:accept,reason:'checked'});
        return {state:'completed',text};
      },budget);
    }
    return {state:'ended'};
  };
  const key='primary', args={...request,create:[]};
  beginProgress(db,'owner',key,'goal',undefined,true);
  beginProgress(db,'owner','other-run','parallel',undefined,true);
  const initial=await launch(db,cfg,'owner',args,guard,manage,budget,trackLaunch(db,'owner',key,args));
  original=initial.ref;
  const revise=(feedback,owner='owner')=>savedWork(db,cfg,owner,{action:'revise',project:'test',ref:original,feedback},guard,manage,budget,key);
  assert.equal(initial.state,'review');
  const old=lastCommand(await run('diff '+original));
  await assert.rejects(revise('check','other'));
  accept=false;
  assert.equal((await revise('fix issue')).state,'failed');
  assert.equal(getJob(db,'owner',original).state,'review');
  await assert.rejects(run(old));
  assert.ok((await revise('fix issue')).duplicate);
  accept=true;
  const next=await revise('fix another issue');
  assert.equal(next.state,'review');
  assert.equal(getJob(db,'owner',original).state,'superseded');
  assert.ok(discoverProgress(db,'owner').find(p=>p.goal==='goal').jobs.some(j=>j.ref===next.ref));
  assert.equal(recoverJob(db,cfg,'owner',{project:'test',ref:original}).replacement.ref,next.ref);
  assert.equal(recoverJob(db,cfg,'owner',{project:'test',ref:next.ref}).parent,original);
  assert.equal(seen.length,6);
  assert.equal(git('diff','HEAD').length,0);
});

test('working diff reads only selected tracked files and refuses secrets',async t=>{
  const {cfg,root}=editingFixture(t);
  const {workingDiff}=await import('./checkout.mjs');
  const p=cfg.projects.test;
  assert.equal(workingDiff(p,['note.md']).diff,'');
  writeFileSync(join(root,'note.md'),'new text');
  assert.match(workingDiff(p,['note.md']).diff,/\+new text/);
  assert.throws(()=>workingDiff(p,['../note.md']));
  assert.throws(()=>workingDiff({...p,rmjProfile:'worker'},['note.md']));
  writeFileSync(join(root,'note.md'),'token = "abcdefghijklmnop"');
  assert.throws(()=>workingDiff(p,['note.md']));
});

test('a short backward clock step waits for real draft time and rechecks consent without extending it',async t=>{
  const {db,prepare,run,confirm}=fixture(t);
  const ref=await prepare(), before=getJob(db,'owner',ref).created;
  const code=await confirm(ref);
  let now=before-10, starts=0, checks=0;
  t.mock.method(Date,'now',()=>now);
  const start=async action=>{if(action==='start') starts++;return {state:'running'};};
  await assert.rejects(run(code,start,async()=>true,()=>{throw Error('revoked');}),/revoked/);
  assert.equal(starts,0);
  await assert.rejects(run(code,start),/clock did not recover/);
  now=before-3000;
  await assert.rejects(run(code,start),/in the future/);
  now=before-10;
  await run(code,start,async()=>true,()=>{checks++;now=before+1;});
  assert.ok(checks>1);
  assert.equal(starts,1);
  assert.equal(getJob(db,'owner',ref).created,before);
  await assert.rejects(run(code,start));
  assert.equal(starts,1);
});

test('a clock correction just over two seconds holds the original draft and starts it exactly once',async t=>{
  const {db,prepare,run,confirm}=fixture(t);
  const ref=await prepare(), code=await confirm(ref), created=getJob(db,'owner',ref).created;
  let now=created-2135, starts=0, probes=0;
  t.mock.method(Date,'now',()=>now);
  const start=async action=>{
    assert.equal(action,'start');
    assert.ok(now>=created);
    starts++;
    return {state:'running'};
  };
  const pending=run(code,start,async()=>{ probes++; return true; });
  assert.equal(db.isTransaction,false);
  assert.equal(probes,0);
  assert.equal(starts,0);
  assert.equal(getJob(db,'owner',ref).state,'draft');
  now=created+1;
  await pending;
  assert.equal(getJob(db,'owner',ref).created,created);
  await assert.rejects(run(code,start));
  assert.equal(probes,1);
  assert.equal(starts,1);
});

test('a draft cannot wait in a transaction or wait twice during one launch',async t=>{
  const {db,prepare,run,confirm}=fixture(t);
  const ref=await prepare(), code=await confirm(ref), created=getJob(db,'owner',ref).created;
  let now=created-10;
  t.mock.method(Date,'now',()=>now);
  const start=()=>assert.fail('unexpected dispatch');
  db.exec('BEGIN IMMEDIATE');
  try { await assert.rejects(run(code,start),/Draft time unavailable/); }
  finally { db.exec('ROLLBACK'); }
  const pending=run(code,start,async()=>{now=created-12;return true;});
  now=created+1;
  await assert.rejects(pending,/Draft time unavailable/);
  assert.equal(getJob(db,'owner',ref).state,'draft');
});

test('a nonce replaced during a clock correction cannot launch the earlier draft',async t=>{
  const {db,prepare,run,confirm}=fixture(t);
  const ref=await prepare(), code=await confirm(ref), at=getJob(db,'owner',ref).created;
  let now=at-10;
  t.mock.method(Date,'now',()=>now);
  await assert.rejects(run(code,()=>assert.fail('stale start'),async()=>true,()=>{
    now=at+1;
    db.prepare("UPDATE jobs SET nonce=NULL WHERE ref=?").run(ref);
  }),/Draft changed/);
  assert.equal(getJob(db,'owner',ref).state,'draft');
});


test('Russian job and notice labels preserve state and keep notifications free of task data', async t => {
  const {jobLabel,noticeText}=await import('./events.mjs');
  assert.match(jobLabel('review'),/Ожидает проверки/);
  assert.doesNotMatch(jobLabel('review'),/Завершено|слито/i);
  assert.match(jobLabel('merged'),/Слито локально/);
  assert.equal(jobLabel('__proto__'),'❔ Состояние неизвестно');
  const message=noticeText([
    {ref:'a1b2c3d4e5',state:'review',task:'secret task',project:'secret project'},
    {ref:'bad\n/atlas stop a1b2c3d4e5',state:'secret state'}
  ]);
  assert.match(message,/🔎 Ожидает проверки · \/atlas status a1b2c3d4e5/);
  assert.match(message,/❔ Состояние неизвестно · \/atlas list/);
  assert.doesNotMatch(message,/secret|stop/);
  const {db,run,prepare}=fixture(t);
  const ref=await prepare();
  db.prepare("UPDATE jobs SET state='review',result='test result' WHERE ref=?").run(ref);
  const brief=await run('brief '+ref);
  assert.match(brief,/🔎 Ожидает проверки · review/);
  assert.match(brief,/Check changes/);
  assert.match(brief,/test result/);
  const detail=await run('status '+ref);
  assert.match(detail,/🔎 Ожидает проверки · review/);
  assert.match(detail,/test result/);
  assert.match(detail,/Обновлено .* МСК/);
  const list=await run('list');
  assert.match(list,/🔎 Ожидает проверки · [\w.-]+ · terra · \d\d\.\d\d\.\d{4}/);
  assert.match(list,/На проверку · 1 · \/atlas list review/);
  assert.ok(list.includes('/atlas status '+ref));
  assert.doesNotMatch(list,/handoff ID|stop ID/);
  assert.match(await run(''),/handoff ID/);
});
