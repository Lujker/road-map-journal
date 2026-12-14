import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { openSync, closeSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deepseekModels, profile } from './dsh.mjs';
import { dshInstall } from './deepseek.mjs';
import { sandbox } from './worker.mjs';

let installed = false;
try { installed = existsSync(dshInstall()) && existsSync('/usr/bin/bwrap'); } catch {}

test('pinned DSH sends one tool-free request for the selected model, with synthetic auth and no network', {skip:!installed}, t => {
  const dir = mkdtempSync(join(tmpdir(),'atlas-dsh-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const mock = join(dir,'mock.mjs');
  writeFileSync(mock, `
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (String(url) !== 'https://api.deepseek.com/anthropic/v1/messages' || body.tools?.length ||
          body.max_tokens !== 6000 || !JSON.stringify(body.messages).includes('answer sample')) throw Error();
      console.error('checked:' + body.model);
      const frames = [
        {type:'message_start',message:{type:'message',role:'assistant',id:'msg_test',model:body.model,content:[],usage:{input_tokens:50,output_tokens:0}}},
        {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'sample-ok'}},
        {type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:2}},
        {type:'message_stop'}];
      return new Response(frames.map(f=>'event: '+f.type+'\\ndata: '+JSON.stringify(f)+'\\n\\n').join(''),{headers:{'content-type':'text/event-stream'}});
    };`);
  const patch = join(dir,'profile.yml');
  for (const [agent,model] of Object.entries(deepseekModels)) {
    writeFileSync(patch,JSON.stringify(profile(agent)));
    const args = sandbox(agent).filter(x=>x!=='--share-net');
    const file = join(dir,'fixture');
    writeFileSync(file,JSON.stringify({version:1,refs:{DEEPSEEK_API_KEY:'sk-fakefakefakefakefakefakefake'}}));
    const fd = openSync(file, 'r');
    const result = spawnSync('/usr/bin/bwrap',[...args,'--ro-bind',patch,'/tmp/atlas.yml','--ro-bind',mock,'/tmp/mock.mjs',
      '--','/runtime/node','--import','/tmp/mock.mjs','/runtime/dsh/lib/bin.js','--profile','headless','--patch','/tmp/atlas.yml','--json','-'],
      {env:{},timeout:15000,encoding:'utf8',input:'answer sample',stdio:['pipe','pipe','pipe',fd]});
    closeSync(fd);
    assert.equal(result.status,0,result.stderr);
    const events = result.stdout.trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(events.at(-1).text,'sample-ok');
    assert.equal(events.find(e=>e.phase==='step_end').usage.inputTokens,50);
    assert.equal(result.stderr.trim(),'checked:'+model);
  }
});
