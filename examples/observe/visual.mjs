import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { validPath } from './checkout.mjs';


const digest = data => createHash('sha256').update(data).digest('hex');
const sizes = [[1280,800],[390,844]];
const folder = () => join(homedir(), '.openclaw/media/atlas-screens');
export const browser = () => join(homedir(), '.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64');

// Static HTML only. Chrome's sandbox stays enabled inside a separate, offline mount namespace.
export async function renderPage(cwd, page, chrome = browser(), inspection) {
  if (!validPath(page) || !page.endsWith('.html') || realpathSync(join(cwd,page)) !== join(cwd,page) ||
      !lstatSync(join(cwd,'.git')).isFile()) throw Error('Invalid page');
  const require = createRequire(join(homedir(),'.local/share/openclaw-app/node_modules/openclaw/package.json'));
  const {chromium} = require('playwright-core');
  const temp = mkdtempSync('/tmp/atlas-render-');
  try {
    writeFileSync(join(temp,'empty'),'');
    const args = ['--die-with-parent','--unshare-all','--clearenv','--setenv','HOME','/tmp',
      '--setenv','LANG','C.UTF-8','--proc','/proc','--dev','/dev','--tmpfs','/tmp',
      '--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64'];
    for (const dir of ['/usr/lib','/usr/lib64','/usr/share/fonts','/usr/share/fontconfig','/etc/fonts'])
      args.push('--ro-bind',dir,dir);
    args.push('--ro-bind',chrome,'/chrome','--ro-bind',cwd,'/work','--ro-bind',join(temp,'empty'),'/work/.git',
      '--chdir','/work','--','/chrome/chrome-headless-shell','--headless','--disable-gpu',
      '--disable-dev-shm-usage','--remote-debugging-pipe','--hide-scrollbars','--no-first-run');
    inspection?.signal.throwIfAborted();
    const instance = await chromium.launch({executablePath:'/usr/bin/bwrap',args,env:{},timeout:10000,ignoreDefaultArgs:true});
    const stop=()=>{ void instance.close().catch(()=>{}); };
    inspection?.signal.addEventListener('abort',stop,{once:true});
    try {
      inspection?.signal.throwIfAborted();
      const images = [];
      for (const [width,height] of sizes) {
        const tab = await instance.newPage({viewport:{width,height},javaScriptEnabled:false,offline:true});
        const url = 'file:///work/'+page;
        await tab.goto(url,{timeout:10000});
        if (inspection) {
          if (tab.url()!==url) throw Error();
          const session=await tab.context().newCDPSession(tab);
          const {cssContentSize}=await session.send('Page.getLayoutMetrics');
          images.push({width,height,contentWidth:cssContentSize.width,contentHeight:cssContentSize.height,
            horizontalOverflow:cssContentSize.width>width});
          await tab.close();
          continue;
        }
        const png = await tab.screenshot({timeout:10000});
        if (tab.url() !== url || png.length > 5*1024*1024 || png.readUInt32BE(0) !== 0x89504e47 ||
            png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw Error();
        images.push(png);
        await tab.close();
      }
      return images;
    } finally {
      inspection?.signal.removeEventListener('abort',stop);
      await instance.close();
    }
  } finally { rmSync(temp,{recursive:true,force:true}); }
}

export function storeScreens(id, images) {
  const dir = folder();
  mkdirSync(dir,{recursive:true,mode:0o700});
  if (!/^[a-f0-9]{32}$/.test(id) || realpathSync(dir)!==dir) throw Error();
  for (const name of readdirSync(dir)) {
    if (/^[a-f0-9]{32}-[a-f0-9]{64}\.png$/.test(name) && lstatSync(join(dir,name)).mtimeMs < Date.now()-7*86400000)
      rmSync(join(dir,name),{force:true});
  }
  return images.map(image => {
    const hash = digest(image);
    const path = join(dir,id+'-'+hash+'.png');
    try { writeFileSync(path,image,{mode:0o600,flag:'wx'}); }
    catch (e) { if (e.code!=='EEXIST' || digest(readFileSync(path)) !== hash) throw e; }
    return hash;
  });
}

export function screenPaths(job) {
  if (job?.state !== 'review' || !/^[a-f0-9]{32}$/.test(job.id)) throw Error();
  const {screens} = JSON.parse(job.edit);
  if (!Array.isArray(screens) || screens.length !== sizes.length) throw Error();
  return screens.map(hash=>{
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error();
    const path = join(folder(),job.id+'-'+hash+'.png');
    if (realpathSync(path)!==path || digest(readFileSync(path))!==hash) throw Error();
    return path;
  });
}
