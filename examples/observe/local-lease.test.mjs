import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resumeLocal, localState, pauseLocal, acknowledgeLocal, recordReport } from './local-lease.mjs';

const week = 7 * 24 * 60 * 60 * 1000;

test('expiry persists across connections and needs an explicit resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-'));
  try {
    let db = new DatabaseSync(join(dir, 'db'));
    assert.equal(localState(db, 'a', 0).state, 'off');
    assert.equal(resumeLocal(db, 'a', 100).generation, 1);
    db.close();
    db = new DatabaseSync(join(dir, 'db'));
    assert.equal(localState(db, 'a', 100 + week - 1).state, 'active');
    assert.equal(localState(db, 'a', 100 + week).reason, 'expired');
    assert.equal(acknowledgeLocal(db, 'a', 101 + week).state, 'paused');
    assert.equal(resumeLocal(db, 'a', 102 + week).generation, 2);
    assert.equal(localState(db, 'b', 0).state, 'off');
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unique reports, generations, acknowledgement and explicit pause', () => {
  const db = new DatabaseSync(':memory:');
  const gen = resumeLocal(db, 'a', 0).generation;
  assert.equal(recordReport(db, 'a', gen, 'same', 1).count, 1);
  assert.equal(recordReport(db, 'a', gen, 'same', 1).count, 1);
  const next = acknowledgeLocal(db, 'a', 2);
  assert.equal(next.count, 0);
  assert.equal(next.expires, week + 2);
  assert.equal(recordReport(db, 'a', gen, 'stale', 3).count, 0);
  for (let i = 0; i < 11; i++) recordReport(db, 'a', next.generation, String(i), 3);
  assert.equal(localState(db, 'a', 3).state, 'active');
  assert.equal(localState(db, 'a', 3).count, 11);
  assert.equal(localState(db, 'a', 3).expires, week + 2);
  assert.equal(recordReport(db, 'a', next.generation, 'extra', 3).count, 12);
  const renewed = acknowledgeLocal(db, 'a', 4);
  assert.equal(renewed.state, 'active');
  assert.equal(renewed.count, 0);
  assert.equal(renewed.expires, week + 4);
  assert.equal(renewed.generation, next.generation + 1);
  assert.equal(pauseLocal(db, 'a', 5).reason, 'paused');
  assert.equal(acknowledgeLocal(db, 'a', 6).state, 'paused');
  db.close();
});
test('reply with the report ID does not renew the lease', async () => {
  const { replyToReport } = await import('./local-lease.mjs');
  const db = new DatabaseSync(':memory:');
  try {
    const lease = resumeLocal(db, 'a');
    recordReport(db, 'a', lease.generation, 'telegram:42');
    const before = localState(db, 'a');
    const ctx = { channelId: 'telegram', conversationId: '7', accountId: 'default' };
    const event = { senderId: '7', from: 'telegram:7', messageId: '42', replyToId: '42' };
    assert.equal(replyToReport(db, 'a', event, ctx), false);
    assert.deepEqual(localState(db, 'a'), before);
    assert.equal(replyToReport(db, 'a', { ...event, messageId: '43' }, ctx), true);
  } finally { db.close(); }
});
test('legacy reports pause stays paused until explicit resume', () => {
  const db = new DatabaseSync(':memory:');
  const gen = resumeLocal(db, 'a', 0).generation;
  recordReport(db, 'a', gen, 'old', 1);
  db.prepare("UPDATE local_leases SET state='paused', reason='reports', count=10 WHERE owner=?").run('a');
  assert.equal(localState(db, 'a', 2).reason, 'reports');
  assert.equal(recordReport(db, 'a', gen, 'new', 3).count, 10);
  assert.equal(acknowledgeLocal(db, 'a', 4).state, 'paused');
  assert.equal(localState(db, 'a', week + 1).reason, 'reports');
  assert.equal(resumeLocal(db, 'a', week + 2).state, 'active');
  db.close();
});
test('Telegram direct reply must match this owner, channel and lease; duplicate cannot renew',async()=>{
  const {replyToReport}=await import('./local-lease.mjs');
  const {deliveryId}=await import('./notify.mjs');
  const db=new DatabaseSync(':memory:');
  const receipt={action:'send',channel:'telegram',dryRun:false,messageId:'42',payload:{chatId:7,messageId:42}};
  const parse=patch=>deliveryId('telegram','7',{stdout:JSON.stringify({...receipt,...patch})});
  for (const bad of [{dryRun:true},{ok:false},{channel:'vk'},{payload:{chatId:8}},{messageId:'41'},{payload:{deliveryStatus:'partial_failed'}}])
    assert.throws(()=>parse(bad));
  const s=resumeLocal(db,'a');
  recordReport(db,'a',s.generation,parse({}));
  const ctx={channelId:'telegram',conversationId:'7',accountId:'default'};
  const event={senderId:'7',from:'telegram:7',messageId:'43',replyToId:'42'};
  const reply=(e={},c={})=>replyToReport(db,'a',{...event,...e},{...ctx,...c});
  for (const e of [{senderId:'8'},{messageId:'40'},{replyToId:'41'},{from:'group:7'}]) assert.equal(reply(e),false);
  assert.equal(reply({}, {accountId:'other'}),false);
  assert.equal(reply({}, {conversationId:'-7'}),false);
  assert.equal(replyToReport(db,'b',event,ctx),false);
  for (const content of ['Подробнее','/atlas feedback useful atlas','/atlas later 123456789a 2','/atlas receipt 42'])
    assert.equal(reply({content}),false);
  assert.equal(reply({isForwarded:true}),false);
  assert.equal(reply(),true);
  const fresh=localState(db,'a');
  assert.equal(fresh.count,0);
  recordReport(db,'a',fresh.generation,'telegram:44');
  assert.equal(reply(),false);
  assert.equal(localState(db,'a').count,1);
  pauseLocal(db,'a');
  assert.equal(reply({replyToId:'44',messageId:'45'}),false);
  assert.equal(localState(db,'a').state,'paused');
  db.close();
});

test('one Telegram receipt must agree with the channel, recipient and nested transport evidence',async()=>{
  const {deliveryId}=await import('./notify.mjs');
  const raw={messageId:'71',chatId:'7'};
  const receipt={primaryPlatformMessageId:'71',platformMessageIds:['71'],parts:[{platformMessageId:'71',raw}],raw:[raw]};
  const result={channel:'telegram',target:{kind:'chat',id:'7'},messageId:'71',receipt};
  const payload={channel:'telegram',to:'telegram:7',result,deliveryStatus:'sent',payloadOutcomes:[{status:'sent',resultCount:1}]};
  const cli={action:'send',channel:'telegram',dryRun:false,handledBy:'plugin',messageId:'71',payload};
  const read=r=>deliveryId('telegram','7',{stdout:JSON.stringify(r)});
  assert.equal(read(cli),'telegram:71');
  for(const patch of [
    {channel:'vk'},{to:'telegram:8'},{deliveryStatus:'failed'},{deliveryStatus:'pending'},
    {payloadOutcomes:[{status:'sent'},{status:'failed'}]},
    ...[{channel:'vk'},{messageId:'76'},{target:{kind:'chat',id:'9'}},{target:{kind:'thread',id:'7'}},{sentBeforeError:true},
      ...[{primaryPlatformMessageId:'72'},{raw:[{...raw,chatId:8}]},{parts:[{raw:{chatId:9}}]}].map(r=>({receipt:{...receipt,...r}}))
    ].map(p=>({result:{...result,...p}}))
  ]) assert.throws(()=>read({...cli,payload:{...payload,...patch}}),/unconfirmed/i,JSON.stringify(patch));
  assert.throws(()=>read({...cli,chatId:'8'}));
  // A text can span several platform messages. The CLI can identify the last part while the primary is first.
  const second={platformMessageId:'72',raw:{messageId:'72',chatId:'7'}};
  const split={...receipt,platformMessageIds:['71','72'],parts:[...receipt.parts,second],raw:[raw,second.raw]};
  const parts=r=>read({...cli,payload:{...payload,result:{...result,receipt:r}}});
  assert.equal(parts(split),'telegram:71');
  const actual={...cli,messageId:'72',payload:{...payload,result:{...result,messageId:'72',receipt:split}}};
  assert.equal(read(actual),'telegram:72');
  for(const bad of [{primaryPlatformMessageId:'77'}, {sourceResults:[{messageId:71},{messageId:99}]},
        {parts:split.parts.slice(0,1)}, {platformMessageIds:['71','74']},
        {raw:[raw,{...second.raw,receipt:{raw:[{messageId:'72',chatId:'8'}]}}]}]) {
    const changed={...actual.payload.result,receipt:{...split,...bad}};
    assert.throws(()=>read({...actual,payload:{...actual.payload,result:changed}}),/unconfirmed/i);
  }
  const plain={action:'send',channel:'telegram',dryRun:false,messageId:'72',payload:{ok:true,messageId:72,chatId:7,receipt:{}}};
  assert.equal(read(plain),'telegram:72');
  assert.throws(()=>read({...plain,messageId:['72']}));
  for (const bad of [{platformMessageIds:['72','72']},{raw:[{error:'failed',messageId:'72'}]},'pending'])
    assert.throws(()=>read({...plain,payload:{...plain.payload,receipt:bad}}),/unconfirmed/i);
  assert.equal(deliveryId('vk','7',{stdout:JSON.stringify({...plain,channel:'vk'})}),'vk:72');
  for (const messageId of [' ',0,-1,'bad','1\n2']) assert.throws(()=>deliveryId('vk','7',
    {stdout:JSON.stringify({action:'send',channel:'vk',dryRun:false,messageId})}));
  assert.throws(()=>parts({...split,parts:[...receipt.parts,{...second,raw:{...second.raw,chatId:'8'}}]}));
  assert.throws(()=>parts({...split,parts:[...receipt.parts,{...second,raw:{...second.raw,messageId:'75'}}]}));
  assert.throws(()=>parts({...split,platformMessageIds:['71','74']}));
});
