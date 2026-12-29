import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { copyHints } from './rmj.mjs';

test('Telegram command hints are copyable and preserve reply metadata', () => {
  const reply = { text: '/atlas more abc123\n/tasks да abcdef1234\n```diff\n/atlas untouched\n```', channelData: { telegram: { buttons: [] } } };
  assert.deepEqual(copyHints(reply, 'telegram'), { ...reply, text: '`/atlas more abc123`\n`/tasks да abcdef1234`\n```diff\n/atlas untouched\n```' });
  assert.equal(copyHints(reply, 'tui'), reply);
  assert.equal(copyHints(copyHints(reply, 'telegram'), 'telegram').text, copyHints(reply, 'telegram').text);
});

test('attention pagination stays on one copyable command and is plain in VK',()=>{
  const text='Далее · /atlas attention 12';
  assert.equal(copyHints({text},'telegram').text,'Далее · `/atlas attention 12`');
  assert.equal(copyHints({text},'vk').text,text);
});

test('copy only the command and keep any explanation outside',()=>{
  const text='Сверьте /tasks и повторите. /atlas mode full или /atlas mode trusted.\n/atlas more 9a4edc39f87b7ca6';
  assert.equal(copyHints({text},'telegram').text,'Сверьте `/tasks` и повторите. `/atlas mode full` или `/atlas mode trusted`.\n`/atlas more 9a4edc39f87b7ca6`');
});

test('a saved result command includes the whole assignment ID on Telegram and stays plain in VK',()=>{
  const text='Открыть итог · /atlas result 0123456789abcdef.';
  assert.equal(copyHints({text},'telegram').text,'Открыть итог · `/atlas result 0123456789abcdef`.');
  assert.equal(copyHints({text},'vk').text,text);
});
