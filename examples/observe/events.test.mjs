import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openJobs } from './jobs.mjs';
import { syncEvents, listEvents, ackEvent } from './events.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'rmj-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let d = openJobs(root);
  t.after(() => d.close());
  const add = (owner, ref, state, created, updated = created) => {
    d.prepare(`INSERT INTO jobs(id,ref,owner,project,agent,task,files,revision,parent,created,updated,state,nonce,result,checkpoint,edit)
      VALUES(?,?,?,?,'glm','secret task','[]','',NULL,?,?,?,NULL,'secret result','','')`)
      .run(ref + ref + ref, ref, owner, 'atlas', created, updated, 'draft');
    d.prepare('UPDATE jobs SET state=? WHERE ref=?').run(state,ref);
  };
  return { d, add, root, reopen() { d.close(); return d = openJobs(root); } };
}

test('only significant states of this owner are recorded, listed newest first without owner or task text', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  add('me', 'blockedjob', 'blocked', now - 4000);
  add('me', 'runningjob', 'running', now - 3000);
  add('other', 'foreignjob', 'failed', now - 2000);
  syncEvents(d, 'me');
  const events = listEvents(d, 'me');
  assert.deepEqual(events.map(e => [e.ref, e.state]).sort(), [['blockedjob', 'blocked'], ['reviewjob', 'review']]);
  for (const event of events) assert.deepEqual(Object.keys(event).sort(), ['at', 'id', 'project', 'ref', 'state']);
});

test('repeated syncs dedupe by job and state even when a diff view touches jobs.updated', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  syncEvents(d, 'me');
  const first = listEvents(d, 'me');
  d.prepare('UPDATE jobs SET updated=? WHERE ref=?').run(now, 'reviewjob');
  syncEvents(d, 'me');
  assert.deepEqual(listEvents(d, 'me'), first);
});

test('a state change hides the stale event; review after refresh counts as a new event', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  syncEvents(d, 'me');
  const [reviewed] = listEvents(d, 'me');
  d.prepare("UPDATE jobs SET state='merged' WHERE ref=?").run('reviewjob');
  syncEvents(d, 'me');
  const [merged] = listEvents(d, 'me');
  assert.equal(merged.state, 'merged');
  assert.notEqual(merged.id, reviewed.id);
  assert.equal(listEvents(d, 'me').length, 1);
  d.prepare("UPDATE jobs SET state='draft',created=?,nonce=NULL WHERE ref=?").run(now, 'reviewjob');
  syncEvents(d, 'me');
  assert.deepEqual(listEvents(d, 'me'), []);
  d.prepare("UPDATE jobs SET state='review' WHERE ref=?").run('reviewjob');
  syncEvents(d, 'me');
  const [again] = listEvents(d, 'me');
  assert.equal(again.state, 'review');
  assert.notEqual(again.id, reviewed.id);
});

test('ack removes exactly one event of this owner; retention and cap bound the table', t => {
  const now = Date.now();
  const { d, add } = fixture(t);
  add('me', 'reviewjob', 'review', now - 5000);
  syncEvents(d, 'me');
  const [event] = listEvents(d, 'me');
  assert.equal(ackEvent(d, 'other', event.id), false);
  assert.equal(ackEvent(d, 'me', event.id), true);
  assert.equal(ackEvent(d, 'me', event.id), false);
  assert.deepEqual(listEvents(d, 'me'), []);
  syncEvents(d, 'me');
  assert.deepEqual(listEvents(d, 'me'), []);
  add('me','old','failed',now - 8*86400000);
  for (let i=0;i<25;i++) add('me','job'+i,'blocked',now+i);
  syncEvents(d, 'me');
  assert.equal(d.prepare('SELECT count(*) AS n FROM events').get().n,20);
  assert.equal(listEvents(d,'me').length,10);
});

test('read state survives reopening and a diff view', t => {
  const {d,add,reopen} = fixture(t);
  add('me','r','review',Date.now());
  ackEvent(d,'me',listEvents(d,'me')[0].id);
  const next = reopen();
  next.exec("UPDATE jobs SET updated=updated+5 WHERE ref='r'");
  syncEvents(next,'me');
  assert.deepEqual(listEvents(next,'me'),[]);
});

test('notifications require explicit consent, keep inbox on delivery failure and never replay', async t => {
  const {notify} = await import('./notify.mjs');
  const {ownerKey} = await import('./index.mjs');
  const {eventCommand} = await import('./events.mjs');
  const cfg = {commands:{ownerAllowFrom:['telegram:7']}, channels:{telegram:{
    allowFrom:['7'],dmPolicy:'allowlist',groupPolicy:'disabled'}}};
  const owner = ownerKey(cfg,'telegram','7');
  const {d,add,root} = fixture(t);
  const notices = [];
  const tick = () => notify(()=>cfg,ownerKey,new AbortController().signal,async (channel,id,text) => {
    notices.push([channel,id,text]); throw Error();
  },root);
  add(owner,'old','blocked',Date.now()-10000);
  await tick();
  eventCommand(d,owner,'watch','on');
  await tick();
  assert.equal(notices.length,0);
  add(owner,'ref1','limit',Date.now()+1);
  await tick();
  await tick();
  assert.deepEqual(notices,[['telegram','7','Атлас · limit · /atlas status ref1']]);
  assert.equal(listEvents(d,owner).length,2);
  add(owner,'ref2','blocked',Date.now()+2);
  cfg.channels.telegram.allowFrom = [];
  await tick();
  cfg.channels.telegram.allowFrom = ['7'];
  eventCommand(d,owner,'watch','off');
  await tick();
  assert.equal(notices.length,1);
});
