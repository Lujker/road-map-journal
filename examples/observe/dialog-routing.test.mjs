import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceMatches,sourcePage} from './checkout.mjs';
import {dialogRoute} from './assignment.mjs';

test('controller literal matches are bounded and resumable without replay',()=>{
  const text='🙂start '+('a.*b '.repeat(19));
  const hits=[];
  let offset=0;
  do {
    const page=sourceMatches(text,'a.*b',offset);
    assert.ok(page.matches.length<=8);
    assert.ok(page.nextOffset===null||page.nextOffset>offset);
    for(const hit of page.matches){
      assert.ok(sourcePage(text,hit.offset).text.startsWith(hit.text));
      assert.equal(text.slice(hit.at,hit.at+4),'a.*b');
      hits.push(hit.at);
    }
    offset=page.nextOffset;
  } while(offset!==null);
  assert.deepEqual(hits,Array.from({length:19},(_,i)=>8+i*5));
  assert.deepEqual(sourceMatches(text,'a.+b'),{matches:[],nextOffset:null});
});
test('controller preserves whole-source safety, valid offsets and Unicode boundaries',()=>{
  const text='🙂'+'a'.repeat(99)+'X'+'b'.repeat(159)+'🙂';
  const [hit]=sourceMatches(text,'X').matches;
  assert.equal(hit.offset,0);
  assert.ok(hit.text.endsWith('b'));
  assert.ok(hit.text.isWellFormed());
  for(const key of [null,1,'', ' ','\n','\ud800','a'.repeat(141)])assert.throws(()=>sourceMatches(text,key));
  for(const offset of [1,-1,0.2,NaN,text.length+1])assert.throws(()=>sourceMatches(text,'a',offset));
  assert.throws(()=>sourceMatches(text+' '.repeat(300)+'token='+'x'.repeat(24),'X'));
});
test('short follow-ups use a bound report only when available',()=>{
  for(const text of ['Доработай это','Атлас, исправь её!','Переделай его.']){
    assert.equal(dialogRoute(text).initial,'chat');
    assert.match(dialogRoute(text).route,/ambiguous/);
    assert.doesNotMatch(dialogRoute(text,true).route,/ambiguous/);
  }
  assert.equal(dialogRoute('Доработай это',true).initial,'persistent');
  assert.equal(dialogRoute('Доработай это и запусти тесты').initial,'persistent');
  assert.equal(dialogRoute('Покажи состояние доски').initial,'quick');
});
test('only direct reminder requests receive the scheduling hint',()=>{
  for(const text of ['Напоминай по пятницам','Терра, напоминай мне каждый день в 9','Напоминайте еженедельно'])
    assert.match(dialogRoute(text).route,/atlas_employee.*missing subject/);
  for(const text of ['Не напоминай по пятницам','Например, напоминай по пятницам','Он написал «напоминай по пятницам»','А если напоминать каждый день?'])
    assert.doesNotMatch(dialogRoute(text).route,/RMJ reminder/);
});
