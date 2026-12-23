import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox } from './worker.mjs';

const install = '.t3/tools/glm-acp-agent/1.21.1/npm/lib/node_modules/glm-acp-agent';
const skip = !existsSync('/usr/bin/bwrap') || !existsSync(join(homedir(), install));

test('pinned ACP session runs offline without tools, notices, reasoning or credential access outside the fixture', { skip }, t => {
  const root = mkdtempSync(join(tmpdir(), 'atlas-glm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, install, '..'), { recursive: true });
  symlinkSync(join(homedir(), install), join(root, install));
  mkdirSync(join(root, '.config/glm-acp-agent'), { recursive: true });
  writeFileSync(join(root, '.config/glm-acp-agent/credentials.json'), '{"z_ai_api_key":"fixture"}');
  const args = sandbox('glm', root).filter(a => a !== '--share-net');
  const check = spawnSync('/usr/bin/bwrap', [...args, '--', '/runtime/node', '--input-type=module', '-'], {
    env: {}, timeout: 15000, encoding: 'utf8', input: `
      import assert from 'node:assert/strict';
      import { GlmClient } from '/runtime/glm-agent/dist/llm/glm-client.js';
      import { runGlm } from '/runtime/glm.mjs';
      let calls = 0, scenario;
      GlmClient.prototype.fetchUsingLivePool = async function (url, init) {
        calls++;
        const opts = JSON.parse(init.body);
        assert.equal(String(url), 'https://api.z.ai/api/coding/paas/v4/chat/completions');
        assert.equal(opts.model, 'glm-5.3-flash');
        assert.ok(!('tools' in opts) && !('tool_choice' in opts));
        if (scenario === 'review') {
          assert.equal(opts.messages.length,2);
          assert.equal(opts.messages[0].role,'system');
          assert.match(opts.messages[0].content,/ONLY one JSON/);
          assert.deepEqual(opts.messages[1],{role:'user',content:'Check this text'});
        }
        if (scenario === 'limit') return Response.json({error:{message:'sensitive'}}, {status:429, headers:{'x-should-retry':'false'}});
        const model = scenario === 'mismatch' ? 'wrong' : opts.model;
        const tool = scenario === 'tool';
        const frames = [
          {delta:{reasoning_content:'private',content:'part'}},
          {delta: tool ? {tool_calls:[{index:0,id:'bad',function:{name:'web_search',arguments:'{}'}}]} : {content:' two'},
            finish_reason:tool ? 'tool_calls' : 'stop'}
        ];
        return new Response(frames.map(choice => 'data: '+JSON.stringify({model,choices:[choice]})+'\\n\\n').join('')+'data: [DONE]\\n\\n',
          {headers:{'content-type':'text/event-stream'}});
      };
      for (const [name, expected] of [['normal','completed'], ['review','completed'], ['limit','limit'], ['tool','failed'], ['mismatch','failed'], ['wrong','failed']]) {
        scenario = name;
        if (name === 'wrong') process.env.ACP_GLM_MODEL = 'glm-5.4';
        const progress = [];
        const r = await runGlm({cwd:'/work', prompt:'Check this text', review:name==='review', onProgress:t=>progress.push(t)});
        assert.equal(r.state, expected, name);
        assert.equal(r.text, expected === 'completed' ? 'part two' : '');
        assert.doesNotMatch(JSON.stringify(progress), /sensitive|private|web_search/);
        if (name === 'normal') assert.equal(progress.at(-1), r.text);
      }
      assert.equal(calls, 5);
    `,
  });
  assert.equal(check.status, 0, check.stderr || check.error?.message);
});
