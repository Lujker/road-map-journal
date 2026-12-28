import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { browserContent, browserHelp, browserSchema, createBrowser } from '../examples/observe/browser.mjs';
import { installBrowser, browserDoctor } from '../examples/observe/browser-runtime.mjs';

const usage='browser doctor [--mcp] | install [--mcp] | search "запрос" [web|wiki|github] | open URL | mcp [--post https://site/path]';

// The combined application supplies its own transport and ships no setup scripts.
async function standaloneSdk(install=false) {
  const {browserSdk}=await import('./atlas-mcp.mjs');
  const root=browserSdk(install);
  const local=createRequire(join(root,'server.mjs'));
  const sdk=['server/index.js','server/stdio.js','types.js'].map(name=>local('@modelcontextprotocol/sdk/'+name));
  if (typeof sdk[0].Server!=='function' || typeof sdk[1].StdioServerTransport!=='function' ||
      !sdk[2].ListToolsRequestSchema || !sdk[2].CallToolRequestSchema) throw Error('Incomplete MCP SDK');
  return sdk;
}
async function standalone(tool) {
  const [{Server},{StdioServerTransport},{ListToolsRequestSchema,CallToolRequestSchema}]=
    await standaloneSdk().catch(()=>{throw Error('Для MCP проверьте ./atlas browser doctor --mcp');});
  const server=new Server({name:'atlas-browser',version:'1.0.0'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[tool.spec]}));
  server.setRequestHandler(CallToolRequestSchema,async({params},{signal})=>tool.call(params,signal));
  const finished=new Promise(resolve=>{ server.onclose=resolve; });
  process.stdin.once('end',()=>void server.close());
  await server.connect(new StdioServerTransport());
  await finished;
}

// The CLI and the local owner window share the same installer and smoke check.
// An inventory request never installs anything or starts a model.
export async function prepareBrowser(action='doctor') {
  if (action!=='doctor' && action!=='install') throw Error(usage);
  let result;
  try { result=await (action==='doctor'?browserDoctor():installBrowser()); }
  catch (error) {
    result={ready:false,reason:error.message==='checksum_mismatch'?'checksum_mismatch':
      error.code==='ENOENT'?'missing_installer_tool':'install_failed'};
  }
  const fixes={
    linux_x64_bubblewrap_required:'Нужны Linux x64 или WSL и bubblewrap.',
    missing_installer_tool:'Проверьте curl, tar и unzip.',
    checksum_mismatch:'Загрузка повреждена. Установка отменена.',
    install_failed:'Проверьте интернет, права на каталог и свободное место.',
    launch_failed:'Проверьте bubblewrap, системные библиотеки Chromium и доступ к пространствам имён Linux.',
  };
  if (!result.ready && fixes[result.reason]) result.hint=fixes[result.reason];
  return result;
}

export async function browserCli(args,serve=standalone) {
  const [action,value,option]=args;
  if (!args.length || ['--help','-h','help'].includes(action)) return console.log(usage);
  if (args.length>3) throw Error(usage);
  if (action==='mcp' && (args.length===1 || (args.length===3 && value==='--post' && option))) {
    const post=option;
    const session=createBrowser({post});
    const spec={name:'atlas_browser',inputSchema:browserSchema(post),
      description:(post?'One exact POST with send:true to '+post+' once per process. ':'Pages GET only. No submissions. ')+browserHelp,
      annotations:{readOnlyHint:false,destructiveHint:!!post,idempotentHint:false,openWorldHint:true}};
    const call=async(params,signal)=>{
      const result=params?.name===spec.name?await session.run(params.arguments,signal):{ok:false,reason:'unknown_tool'};
      return {content:browserContent(result),isError:!result.ok};
    };
    try { return await serve({spec,call}); }
    finally { await session.close(); }
  }
  let result;
  if ((args.length===1 || args.length===2 && value==='--mcp') && ['doctor','install'].includes(action)) {
    result=await prepareBrowser(action);
    const combined=serve!==standalone;
    const requested=value==='--mcp';
    const install=requested && result.ready && action==='install';
    result.mcpReady=combined || await standaloneSdk(install).then(()=>true,()=>false);
    if (requested && result.ready && !result.mcpReady) {
      result={...result,ready:false,browserReady:true,reason:install?'sdk_install_failed':'sdk_required'};
    }
  } else if (action==='search' && value || action==='open' && args.length===2) {
    const session=createBrowser();
    try {
      result=await session.run(action==='search'?{action,query:value,engine:option??'web'}:{action,url:value});
    } finally { await session.close(); }
  } else throw Error(usage);
  const tips={
    install_required:'Выполните '+(serve===standalone?'./atlas ':'')+'browser install'+(value==='--mcp'?' --mcp':'')+'. Загрузка около 130 МБ.',
    sdk_required:'Проверьте ./atlas browser install --mcp. Нужен npm или готовый SDK для чтения журнала.',
    sdk_install_failed:'Проверьте npm, доступ к реестру и установленный SDK. Браузер остаётся доступен отдельно.',
    rate_limited:'Поисковик ограничил частоту запросов. Можно открыть известный адрес напрямую.',
    search_unavailable:'Поиск недоступен. Проверьте другой источник или откройте публичную ссылку напрямую.'
  };
  if (result.ok===false || result.ready===false) {
    process.exitCode=1;
    result.hint??=tips[result.reason]??usage;
  }
  if (process.stdout.isTTY && ['doctor','install'].includes(action)) {
    if (!result.ready) return console.log('Atlas · проверка браузера\n'+result.hint);
    console.log('Atlas · Chromium '+result.chromium+' готов. Профиль временный.');
    if (result.mcpReady) console.log('Для агента доступен инструмент atlas_browser.');
    else console.log('Чтобы подключить агента, выполните ./atlas browser install --mcp');
    return;
  }
  // Encode all page data, including any untrusted terminal control characters.
  console.log(JSON.stringify(result,null,2));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  browserCli(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
