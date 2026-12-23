import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { browser, renderPage, storeScreens, screenPaths } from './visual.mjs';

const chrome = browser();
test('offline Chromium captures both sizes and rejects modified or retired media',
  { skip:!existsSync(chrome) || !existsSync('/usr/bin/bwrap') }, async t => {
    const root = mkdtempSync(join(tmpdir(),'atlas-static-'));
    const prev = process.env.HOME;
    t.after(()=>{process.env.HOME=prev; rmSync(root,{recursive:true,force:true});});

    writeFileSync(join(root,'.git'),'fixture');
    writeFileSync(join(root,'demo.html'),'<h1>Example</h1>');
    const images = await renderPage(root,'demo.html',chrome);
    assert.deepEqual(images.map(b=>[b.readUInt32BE(16),b.readUInt32BE(20)]),[[1280,800],[390,844]]);
    writeFileSync(join(root,'demo.html'),'<h1>Example</h1><script>document.body.innerText="Changed"</script>');
    assert.deepEqual(await renderPage(root,'demo.html',chrome),images);
    writeFileSync(join(root,'demo.html'),'<div style="width:600px">wide</div>');
    const layouts=await renderPage(root,'demo.html',chrome,{signal:new AbortController().signal});
    assert.deepEqual(layouts.map(x=>x.horizontalOverflow),[false,true]);
    process.env.HOME = root;
    const id = 'a'.repeat(32);
    const job = {id,state:'review',edit:JSON.stringify({screens:storeScreens(id,images)})};
    assert.throws(()=>screenPaths({...job,state:'merged'}));
    writeFileSync(screenPaths(job)[0],'altered');
    assert.throws(()=>screenPaths(job));
  });
