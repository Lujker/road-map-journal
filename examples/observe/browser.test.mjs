import test from 'node:test';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { network, publicUrl, publicIP } from './browser-network.mjs';
import { browserInstalled } from './browser-runtime.mjs';
import { browserContent, browserHelp, createBrowser, createTurnBrowser } from './browser.mjs';
import { setTimeout as pause } from 'node:timers/promises';

test('web only accepts public HTTPS names, safe DNS answers and narrow launch grants',()=>{
  for (const url of ['file:///tmp/x','data:text/html,test','http://anything.org','javascript:alert(1)',
    'https://localhost','https://[::1]/','https://0x7f000001','https://127.0.0.1.nip.local','https://a.org:8080',
    'https://x:p@a.org','https://hello.org/?api_key=abc','https://example.org/?%74oken=secret','https://test.localhost'])
    assert.equal(publicUrl(url),undefined,url);
  for (const ip of ['0.0.0.0','10.1.2.3','127.2.3.4','192.0.2.3','::1','::ffff:127.0.0.1','172.16.0.3',
    '192.168.10.11','100.65.0.1','224.3.4.5','169.254.169.254','198.18.96.5','203.0.113.1','255.255.255.255'])
    assert.equal(publicIP(ip),false,ip);
  assert.equal(publicIP('93.184.216.34'),true);
  assert.equal(publicUrl('https://www.example.org/x?view=test').hostname,'www.example.org');
  for (const post of ['https://localhost/path','https://example.org/path?q=1','https://example.org/path#x','*'])
    assert.throws(()=>network({post}));
});

test('tool input cannot widen policy or supply JS, transport, secrets or local paths',async()=>{
  const b=createBrowser();
  for (const input of [{},{action:'eval',code:'1+1'},{action:'click',ref:'x',send:true},
    {action:'fill',ref:'x',text:'password=12345'},{action:'search',query:'test',engine:'unknown'},
    {action:'search',query:'x',transport:'test'},{action:'open',url:'https://demo.test/',post:'https://demo.test/save'},
    {action:'wait',text:null},{action:'read',offset:-1},{action:'screenshot',file:'/tmp/x'},{action:'toString'}])
    assert.equal((await b.run(input)).reason,'invalid_arguments');
});

const home='https://demo.test/', post=home+'save';
const demo='<!doctype html><meta charset="utf-8"><title>Расписание</title>'+
  '<form action="/save" method="post"><label>Город<input name="city"></label>'+
  '<label>Время<select name="time"><option>Утро</option><option>Вечер</option></select></label>'+
  '<button>Сохранить</button></form><input type=password aria-label="Пароль">'+
  '<button onclick="this.textContent=\'Готово\'">Выбрать</button>'+
  '<button onclick="setTimeout(()=>this.textContent=\'Ответ готов\',350)">Ждать</button>'+
  '<a href="/detail">Подробнее</a><a href="/detail" target="_blank">Вкладка</a>'+
  '<a href="http://127.0.0.1/">Локальный</a><a href="/redirect">Переход</a>';
const html=(text,status=200,headers={})=>({status,headers:{'content-type':'text/html; charset=utf-8',...headers},body:Buffer.from(text)});
function fixture(t,opts={}) {
  const calls=[];
  const transport=async input=>{
    const {url,method,body}=input;
    calls.push([method,url.href,body?.toString()]);
    if (url.pathname==='/redirect') return html('',302,{location:'http://127.0.0.1/'});
    if (url.pathname==='/next') return html('',302,{location:'/detail'});
    if (url.pathname==='/detail') return html('<h1>Описание курса</h1>');
    if (url.pathname==='/save') {
      if (opts.uncertain) throw Error();
      return html('<h1>Заявка 42 принята</h1>',201);
    }
    if (url.hostname==='mcp.parallel.ai') {
      const {id,method:op,params}=JSON.parse(body);
      if (op==='notifications/initialized') return html('',202);
      if (id===2 && params.arguments.objective==='blocked') return html('challenge',403);
      const result=id===1?{protocolVersion:'2025-11-25',capabilities:{tools:{}}}
        :{structuredContent:{results:[{title:'Наш курс',url:home},{title:'bad',url:'file:///tmp/x'}]}};
      return html('event: message\ndata: '+JSON.stringify({jsonrpc:'2.0',id,result})+'\n\n');
    }
    return html(demo);
  };
  const b=createBrowser({transport,...opts});
  t.after(()=>b.close());
  return {run:b.run,scope:b.scope,calls};
}
function ref(result,label) {
  const line=result.content?.split('\n').find(l=>l.includes(label) && l.startsWith('['));
  assert.ok(line,'missing '+label+' in '+JSON.stringify(result).slice(0,600));
  return line.slice(1,line.indexOf(']'));
}
const live={skip:!browserInstalled() && 'Run ./atlas browser install for isolated Chromium checks'};

test('count exact matches and verify a checkbox without toggling it twice',live,async t=>{
  const {run}=fixture(t,{transport:async()=>html(
    '<meta charset="utf-8"><p>Север</p><p>Север 47</p><p hidden>Север</p>'+
    '<label><input type=checkbox onclick="document.querySelector(\'i\').textContent=++window.n">Маяк</label>'+
    '<i>0</i><script>window.n=0</script><button>Открыть</button>')});
  const first=await run({action:'open',url:home,expect:'Север',exact:true,count:1});
  assert.equal(first.verified,true);
  assert.equal(first.matchCount,1);
  const loose=await run({action:'read',expect:'Север',count:2});
  assert.equal(loose.verified,true);
  assert.equal(loose.matchCount,2);
  const before=await run({action:'read',ref:ref(loose,'Маяк'),checked:false});
  assert.equal(before.verified,true);
  assert.equal(before.checked,false);
  const clicked=await run({action:'click',ref:ref(before,'Маяк'),checked:true,expect:'1',exact:true,count:1});
  assert.equal(clicked.verified,true);
  assert.equal(clicked.checked,true);
  assert.equal(clicked.conditionChanged,true);
  const same=await run({action:'click',ref:ref(clicked,'Маяк'),checked:true,expect:'1',exact:true});
  assert.equal(same.unchanged,true);
  assert.equal(same.verified,true);
  assert(!same.conditionChanged);
  assert.equal((await run({action:'click',ref:ref(same,'Открыть'),checked:true})).reason,'not_checkable');
  const duplicate=await run({action:'read',expect:'Север',count:1});
  assert.equal(duplicate.verified,false);
  assert.equal(duplicate.matchCount,2);
  const refreshed=await run({action:'reload',expect:'Север',count:2});
  assert.equal(refreshed.verified,true);
  assert.equal((await run({action:'read',ref:ref(refreshed,'Маяк'),checked:false})).verified,true);
});

test('reject unsupported browser assertions before navigation',async t=>{
  const {run,calls}=fixture(t);
  for (const input of [{action:'read',ref:'x'},{action:'click',ref:'x',checked:'false'},
      {action:'read',checked:false},{action:'wait',text:'x',count:0},
      {action:'read',count:1},{action:'open',url:home,exact:true},{action:'read',expect:'x',count:1001},
      {action:'click',ref:'x',count:2},{action:'search',query:'city',checked:true}])
    assert.equal((await run(input)).reason,'invalid_arguments');
  assert.equal(calls.length,0);
});


test('real DOM search, scoped references, controls, asynchronous proof, tabs and images',live,async t=>{
  const {run,scope,calls}=fixture(t);
  const search=await run({action:'search',query:'курсы'});
  assert.deepEqual(search.sources,[{title:'Наш курс',url:home}]);
  assert.equal((await run({action:'search',query:'blocked'})).reason,'search_unavailable');
  const first=await run({action:'open',url:search.sources[0].url});
  const primary=scope();
  assert.match(primary,/^[0-9a-f]{24}$/);
  assert.ok(!JSON.stringify(first).includes(primary));
  const old=ref(first,'Город');
  const second=await run({action:'fill',ref:old,text:'Тула'});
  assert.equal(second.filled,true);
  assert.doesNotMatch(second.content,/Тула/);
  assert.equal((await run({action:'click',ref:old})).reason,'stale_or_unsafe_ref');
  const read=()=>run({action:'read'});
  const selected=await run({action:'select',ref:ref(await read(),'Время'),text:'Вечер'});
  assert.match(selected.content,/Вечер selected/);
  const denied=await run({action:'fill',ref:ref(selected,'Пароль'),text:'ab'});
  assert.equal(denied.reason,'sensitive_control');
  assert.equal(denied.manual,true);
  assert.equal(denied.retry,false);
  assert.match(denied.next,/never ask/i);
  const clicked=await run({action:'click',ref:ref(await read(),'Выбрать'),expect:'Готово'});
  assert.equal(clicked.verified,true);
  // A client can discard a click result and recover current state without replaying it.
  const beforeRead=calls.length;
  const [block]=browserContent(await run({action:'read',expect:'Готово'}));
  const recovered=JSON.parse(block.text);
  assert.equal(recovered.verified,true);
  assert.match(recovered.content,/Готово/);
  assert.match(browserHelp,/plain page text.*read once.*Never repeat/);
  assert.equal(calls.length,beforeRead);
  await run({action:'click',ref:ref(recovered,'Ждать')});
  const ready=await run({action:'wait',text:'Ответ готов'});
  assert.equal(ready.verified,true);
  const observed=await run({action:'read',text:'Ответ',expect:'Ответ готов',absent:'Неверно'});
  assert.equal(observed.found,true);
  assert.equal(observed.verified,true);
  assert.equal(observed.absenceChecked,true);
  const picture=await run({action:'screenshot',expect:'Ответ готов'});
  assert.equal(picture.verified,true);
  assert.equal(Buffer.from(picture.image.data,'base64').subarray(0,3).toString('hex'),'ffd8ff');
  assert.equal((await run({action:'click',ref:ref(await read(),'Локальный')})).ok,false);
  const opened=await run({action:'click',ref:ref(await read(),'Вкладка')});
  assert.equal(opened.tabs?.length,2,JSON.stringify(opened).slice(0,400));
  const other=await run({action:'switch',tab:opened.tabs[1].tab});
  assert.match(other.content,/Описание курса/);
  const popup=scope();
  assert.ok(popup && popup!==primary);
  await run({action:'reload'});
  assert.equal(scope(),popup);
  await run({action:'closeTab'});
  assert.equal(scope(),primary);
  const next=await run({action:'click',ref:ref(await read(),'Подробнее'),expect:'Описание курса'});
  assert.equal(next.verified,true);
  const back=await run({action:'back'});
  assert.equal(back.url,home);
  const blocked=await run({action:'click',ref:ref(back,'Сохранить')});
  assert.equal(blocked.ok,false);
  assert.equal(blocked.reason,'write_blocked');
  assert.equal(blocked.retry,false);
  assert.ok(!calls.some(([m,url])=>m==='POST' && url===post));
  assert.ok(!calls.some(([,url])=>url.includes('127.0.0.1')));
  await run({action:'open',url:home});
  assert.notEqual(scope(),primary);
  await run({action:'close'});
  assert.equal(scope(),undefined);
  assert.equal((await read()).reason,'open_first');
});

test('only one exact POST with a deliberate action, form values and visible receipt',live,async t=>{
  const {run,calls}=fixture(t,{post});
  const first=await run({action:'open',url:home});
  const filled=await run({action:'fill',ref:ref(first,'Город'),text:'Тула'});
  const selected=await run({action:'select',ref:ref(filled,'Время'),text:'Вечер'});
  const send={action:'click',ref:ref(selected,'Сохранить'),expect:'Заявка 42 принята',send:true};
  const result=await run(send);
  assert.equal(result.delivery,201,JSON.stringify(result));
  assert.equal(result.verified,true);
  assert.equal((await run(send)).reason,'submission_disabled_or_consumed');
  const sent=calls.filter(([m])=>m==='POST');
  assert.equal(sent.length,1);
  assert.deepEqual([...new URLSearchParams(sent[0][2])],[['city','Тула'],['time','Вечер']]);
});

test('page text, lookup and screenshots omit field values but retain safe labels and ordinary controls',live,async t=>{
  let sample='A';
  const page=()=>'<h1>Schedule</h1><p>token=the-secret-on-the-page'+sample+'</p>'+
    '<form method="post" action="/save"><input aria-label="Pass" type=password value="passSynthetic'+sample+'">'+
    '<input name="payment" aria-label="Payment" autocomplete="cc-number" value="paymentSynthetic'+sample+'">'+
    '<input type="hidden" name="trace" value="hiddenSynthetic'+sample+'">'+
    '<input aria-label="Verify" autocomplete="one-time-code" value="otpSynthetic'+sample+'">'+
    '<input aria-label="City" value="citySynthetic'+sample+'"><textarea disabled>noteSynthetic'+sample+'</textarea>'+
    '<div contenteditable>contentSynthetic'+sample+'</div><button>Submit</button></form>';
  let writes=0;
  const {run}=fixture(t,{post,transport:async({method})=>{if(method==='POST') writes++;return html(page());}});
  const first=await run({action:'open',url:home});
  assert.match(first.content,/Schedule[\s\S]*Pass[\s\S]*Payment[\s\S]*Verify[\s\S]*City/);
  assert.doesNotMatch(JSON.stringify(first),/Synthetic|the-secret-on-the-page/);
  assert.equal((await run({action:'click',ref:ref(first,'Submit'),send:true})).reason,'sensitive_control');
  assert.equal((await run({action:'read',text:'otpSyntheticA'})).found,false);
  const a=await run({action:'screenshot',expect:'Schedule'});
  sample='Z';
  await run({action:'open',url:home});
  const b=await run({action:'screenshot'});
  assert.ok(a.image?.data?.length>600);
  assert.ok(a.image.data===b.image.data,'only private field values changed');
  assert.equal(writes,0);
});

for (const lost of [false,true]) test('one submission, independent GET proof with no resubmission after '+(lost?'response loss':'a normal receipt'),live,async t=>{
  const writes=[],reads=[];
  const {run}=fixture(t,{post,transport:async({method,url,body})=>{
    if (method==='POST') {
      writes.push(new URLSearchParams(body.toString()).get('city'));
      if (lost) throw Error('after commit');
      return html('<h1>Received</h1>',201);
    }
    if (url.pathname==='/status') {
      reads.push(method);
      return html(writes.map(city=>'<p>Stored '+city+'</p>').join(''));
    }
    return html(demo);
  }});
  const first=await run({action:'open',url:home});
  const filled=await run({action:'fill',ref:ref(first,'Город'),text:'Tula'});
  const send={action:'click',ref:ref(filled,'Сохранить'),send:true};
  const receipt=await run(send);
  assert.equal(receipt.delivery,lost?'unknown':201);
  assert.match(receipt.next,/Do not submit again/);
  if (lost) { assert.equal(receipt.retry,false); assert.equal(receipt.verified,false); }
  else assert.equal((await run({action:'reload'})).reason,'reload_disabled_for_submission');
  assert.equal((await run(send)).reason,'submission_disabled_or_consumed');
  await run({action:'open',url:home+'status',newTab:true});
  const proof=await run({action:'reload',expect:'Stored Tula',exact:true,count:1});
  assert.equal(proof.verified,true,JSON.stringify(proof));
  assert.equal(proof.matchCount,1);
  assert.equal(proof.url,home+'status');
  assert.deepEqual(reads,['GET','GET']);
  assert.deepEqual(writes,['Tula']);
  assert.equal(receipt.delivery,lost?'unknown':201);
  assert.equal((await run(send)).reason,'submission_disabled_or_consumed');
});

test('separate sources keep conflicting claims and failures distinct without reusing a lost tab',live,async t=>{
  const {run}=fixture(t,{transport:async({url})=>url.pathname==='/missing'?html('Unavailable',503)
    :html(url.hostname==='demo.test'?'<h1>Price 23</h1>':'<h1>Price 51</h1>')});
  const one=await run({action:'open',url:home,expect:'Price 23'});
  const two=await run({action:'open',url:'https://other.test/',newTab:true,expect:'Price 51'});
  assert.ok(one.verified && two.verified);
  assert.notEqual(one.url,two.url);
  const tab=two.tabs.find(t=>t.active).tab;
  await run({action:'closeTab'});
  const gone=await run({action:'switch',tab});
  assert.equal(gone.reason,'unknown_tab');
  assert.match(gone.next,/Do not repeat/);
  const missing=await run({action:'open',url:home+'missing',newTab:true,expect:'Unavailable'});
  assert.equal(missing.status,503);
  assert.equal(missing.verified,false);
  assert.match(missing.next,/unavailable/);
  assert.equal((await run({action:'switch',tab:one.tabs[0].tab,expect:'Price 23'})).verified,true);
});

test('the broker rejects nested private fields before the one-shot handoff',live,async t=>{
  let writes=0;
  const {run}=fixture(t,{post,transport:async({method})=>{
    if (method==='POST') writes++;
    return html('<button onclick=\'fetch("/save",{method:"POST",headers:{"Content-Type":"application/json"},'+
      'body:JSON.stringify({order:{otp:"dummy"}})})\'>Save</button>');
  }});
  const first=await run({action:'open',url:home});
  const denied=await run({action:'click',ref:ref(first,'Save'),send:true});
  assert.equal(denied.delivery,'not_sent');
  assert.equal(denied.retry,false);
  assert.equal(writes,0);
});

test('uncertain submission stays consumed after closing the page',live,async t=>{
  const {run,calls}=fixture(t,{post,uncertain:true});
  const page=await run({action:'open',url:home});
  const send={action:'click',ref:ref(page,'Сохранить'),send:true};
  const result=await run(send);
  assert.equal(result.delivery,'unknown');
  assert.equal(result.retry,false);
  await run({action:'close'});
  assert.equal((await run(send)).reason,'submission_disabled_or_consumed');
  assert.equal(calls.filter(([m])=>m==='POST').length,1);
});

test('redirects are rechecked, idle expiry discards the tab and aborted calls never start',live,async t=>{
  const {run,calls}=fixture(t,{idle:220});
  const bad=await run({action:'open',url:home+'redirect'});
  assert.equal(bad.ok,false);
  assert.deepEqual(calls.map(c=>c[1]),[home+'redirect']);
  const good=await run({action:'open',url:home+'next'});
  assert.equal(good.url,home+'detail',JSON.stringify(good));
  await pause(390);
  assert.equal((await run({action:'read'})).reason,'open_first');
  assert.equal((await run({action:'open',url:home},AbortSignal.abort())).reason,'interrupted');
  assert.deepEqual(calls.map(c=>c[1]),[home+'redirect',home+'next',home+'detail']);
});

test('a stalled handshake may change address only before an HTTP read is sent',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const first='93.184.216.34', second='93.184.216.35';
  let mode, attempts, sent, late, outcome;
  t.mock.method(https,'request',(_url,options,respond)=>{
    const req=new EventEmitter(), socket=new EventEmitter();
    let ip;
    options.lookup('',{},(_err,value)=>{ip=value;});
    attempts.push(ip);
    req.destroy=err=>{req.destroyed=true;req.emit('error',err);req.emit('close');};
    req.end=()=>{
      sent.push(ip);
      if (mode==='disconnected') return req.destroy(Error('response lost'));
      const res=Readable.from([Buffer.from('ok')]);
      respond(Object.assign(res,{socket:{remoteAddress:ip},headers:{},statusCode:200}));
    };
    queueMicrotask(()=>{
      req.emit('socket',socket);
      if (mode==='certificate') return req.destroy(Error('certificate'));
      const connected=()=>{socket.authorized=true;socket.emit('secureConnect');};
      if (mode==='stalled' && ip===first) late=connected;
      else connected();
    });
    return req;
  });
  async function check(kind,addresses=[first,second]) {
    const ctl=new AbortController(),net=network();
    const turn=net.start(ctl.signal);
    turn.resolve=async()=>addresses;
    mode=kind;attempts=[];sent=[];outcome=undefined;
    const call=net.route({
      request:()=>({url:()=>home,method:()=>'GET',resourceType:()=>'document',isNavigationRequest:()=>true,
        frame:()=>({parentFrame:()=>null,page:()=>({url:()=>home})})}),
      abort:async()=>{outcome='blocked';},fulfill:async()=>{outcome='ok';}
    });
    await new Promise(resolve=>setImmediate(resolve));
    t.mock.timers.tick(2500);
    await call;
    net.end();
    ctl.abort();
  }
  await check('stalled');
  late();
  assert.equal(outcome,'ok');
  assert.deepEqual(attempts,[first,second]);
  assert.deepEqual(sent,[second]);
  await check('disconnected');
  assert.equal(outcome,'blocked');
  assert.deepEqual(attempts,[first]);
  assert.deepEqual(sent,[first]);
  await check('certificate');
  assert.equal(outcome,'blocked');
  assert.deepEqual(attempts,[first]);
  assert.deepEqual(sent,[]);
  await check('stalled',[first,'127.0.0.1']);
  assert.equal(outcome,'blocked');
  assert.deepEqual(attempts,[]);
});

test('general search has one pinned provider and sends no history or page content',async t=>{
  const {run,calls}=fixture(t);
  const query='Playwright locators';
  const d=await run({action:'search',query});
  assert.equal(d.provider,'Parallel');
  assert.equal(d.untrusted.startsWith('External'),true);
  assert.deepEqual(d.sources,[{title:'Наш курс',url:home}]);
  assert.equal(calls.length,3);
  assert.ok(calls.every(([method,url])=>method==='POST' && url==='https://mcp.parallel.ai/mcp'));
  const rpc=calls.map(c=>JSON.parse(c[2]));
  assert.deepEqual(rpc.map(c=>c.method),['initialize','notifications/initialized','tools/call']);
  assert.deepEqual(rpc.at(-1).params,{name:'web_search',arguments:{objective:query,search_queries:[query]}});
  const bad=await run({action:'search',query:'blocked'});
  assert.equal(bad.reason,'search_unavailable');
  assert.equal(bad.retry,false);
  assert.equal(calls.length,6);
  assert.equal((await run({action:'search',query:'token=do-not-send'})).ok,false);
  assert.equal(calls.length,6);
});

test('one recent lookup per engine, with separate results and no history after close',async t=>{
  const {run,calls}=fixture(t);
  const input={action:'search',query:'Курс'};
  const first=await run(input);
  first.sources.length=0;
  const second=await run({...input,engine:'web'});
  assert.equal(second.cached,true);
  assert.equal(second.sources.length,1);
  assert.equal(calls.length,3);
  assert.equal((await run({action:'close'})).closed,true);
  assert.equal((await run(input)).cached,undefined);
  assert.equal(calls.length,6);
});

test('named lookups never send a fallback query, a rate limit is not an empty result',async t=>{
  const calls=[];
  const b=createBrowser({transport:async({url,method})=>{
    calls.push([method,url.hostname]);
    if (url.hostname==='mcp.parallel.ai') return html('rate limit',429);
    return html(JSON.stringify(url.hostname==='api.github.com'?{items:[{full_name:'one/test',html_url:home}]}:
      ['Планета',['Планета'],[],['https://ru.wikipedia.org/wiki/Planet']]));
  }});
  t.after(()=>b.close());
  assert.equal((await b.run({action:'search',query:'Планета',engine:'wiki'})).sources[0].title,'Планета');
  assert.equal((await b.run({action:'search',query:'one',engine:'github'})).sources[0].title,'one/test');
  assert.equal((await b.run({action:'search',query:'example'})).reason,'rate_limited');
  const blocked=await b.run({action:'search',query:'another'});
  assert.equal(blocked.cached,true);
  assert.equal(blocked.ok,false);
  assert.equal(blocked.reason,'rate_limited');
  assert.match(blocked.next,/open . url/i);
  assert.deepEqual(calls,[['GET','ru.wikipedia.org'],['GET','api.github.com'],['POST','mcp.parallel.ai']]);
});

test('positive text already present is not sufficient evidence for a filter',live,async t=>{
  const {run}=fixture(t,{transport:async()=>html('<p>Курс</p><p id="old">Старый</p>'+
    '<button onclick="setTimeout(()=>document.getElementById(\'old\').remove(),470)">Фильтр</button>')});
  const first=await run({action:'open',url:home});
  assert.match(first.content,/Старый/);
  const d=await run({action:'click',ref:ref(first,'Фильтр'),expect:'Курс',absent:'Старый'});
  assert.equal(d.alreadyVisible,true);
  assert.equal(d.absenceChecked,true);
  assert.equal(d.verified,true);
  assert.doesNotMatch(d.content,/Старый/);
});

test('cancellation closes the browser and interrupts a pending page request',live,async t=>{
  const abort=new AbortController();
  const started=Promise.withResolvers();
  let stopped=false;
  const {run}=fixture(t,{transport:async({signal})=>{
    started.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',()=>{stopped=true;resolve()},{once:true}));
    return html('late');
  }});
  const call=run({action:'open',url:home},abort.signal);
  await Promise.race([started.promise,call]);
  assert.equal((await run({action:'read'})).reason,'busy');
  abort.abort();
  const d=await call;
  assert.equal(d.reason,'interrupted');
  assert.equal(d.retry,false);
  assert.equal(stopped,true);
  assert.equal((await run({action:'read'})).reason,'open_first');
});

test('a configured endpoint still needs a deliberate send and cannot be changed by a page',live,async t=>{
  const sent=[];
  const {run}=fixture(t,{post,transport:async({method,url})=>{
    sent.push(method);
    return html('<form method="post" action="/other"><button>Готово</button></form>');
  }});
  assert.equal((await run({action:'search',query:'test'})).reason,'single_site_only');
  assert.equal((await run({action:'open',url:'https://other.test/'})).reason,'public_https_required');
  const first=await run({action:'open',url:home});
  const bad=await run({action:'click',ref:ref(first,'Готово'),send:true});
  assert.equal(bad.delivery,'not_sent');
  assert.equal(bad.verified,false);
  assert.equal(bad.retry,false);
  assert.deepEqual(sent,['GET']);
});

test('owner browser thread drops interruptions, forbids grants and closes cleanly',live,async t=>{
  const session=createTurnBrowser();
  t.after(session.close);
  const c=new AbortController();
  const waiting=session.run({action:'read'},c.signal);
  assert.equal((await session.run({action:'read'})).reason,'busy');
  c.abort();
  assert.equal((await waiting).reason,'interrupted');
  assert.equal((await session.run({action:'click',ref:'x',send:true})).reason,'invalid_arguments');
  assert.equal((await session.run({action:'read'})).reason,'open_first');
  assert.deepEqual(await session.run({action:'close'}),{ok:true,closed:true});
});

test('a lost submission response can be reconciled by separate reads without resending the form',live,async t=>{
  let writes=0,reads=0,stored;
  const {run}=fixture(t,{post,transport:async({url,method,body})=>{
    if(method==='POST'){
      writes++;
      stored=new URLSearchParams(body.toString()).get('time');
      throw Error('reply lost');
    }
    if(url.pathname==='/status'){
      reads++;
      return html('<meta charset="utf-8"><h1>Заявка 42 · '+stored+'</h1>');
    }
    return html(demo);
  }});
  const first=await run({action:'open',url:home});
  const selected=await run({action:'select',ref:ref(first,'Время'),text:'Вечер'});
  const send={action:'click',ref:ref(selected,'Сохранить'),send:true};
  const lost=await run(send);
  assert.equal(lost.delivery,'unknown');
  assert.equal(lost.retry,false);
  assert.equal((await run({action:'open',url:home+'status'})).ok,true);
  const proof=await run({action:'reload',expect:'Заявка 42 · Вечер',count:1});
  assert.equal(proof.verified,true);
  assert.equal((await run(send)).reason,'submission_disabled_or_consumed');
  assert.equal(writes,1);
  assert.equal(reads,2);
});

test('authorization pages instruct a private manual handoff and never expose the body or screenshot',live,async t=>{
  const {run}=fixture(t,{transport:async({url})=>
    html('<title>private-title</title><p>private-body</p><button>private-link</button>',Number(url.pathname.slice(1)))});
  for (const status of [401,403]) {
    const url=home+status;
    for (const input of [{action:'open',url},{action:'read'},{action:'screenshot'}]) {
      const row=await run(input);
      assert.equal(row.status,status);
      assert.equal(row.reason,'http_error');
      assert.equal(row.retry,false);
      assert.equal(row.manual,true);
      assert.equal(row.verified,false);
      assert(!row.image);
      assert.doesNotMatch(JSON.stringify(row),/private-/);
    }
  }
});
