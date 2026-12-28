import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { browserContent, browserHelp, browserSchema, createBrowser } from '../examples/observe/browser.mjs';
import { installBrowser, browserDoctor } from '../examples/observe/browser-runtime.mjs';

const usage='browser doctor | install | search "запрос" [web|wiki|github] | open URL | mcp [--post https://site/path]';

// The standalone reader already installs the official SDK. Reuse its modules
// without opening any board, loading local.json or launching the reader.
async function standalone(tool) {
  const root=join(homedir(),'.local/share/atlas/browser');
  const local=createRequire(existsSync(join(root,'node_modules/@modelcontextprotocol/sdk/package.json'))
    ? join(root,'server.mjs') : join(homedir(),'.local/share/atlas-rmj-mcp/server.mjs'));
  let sdk;
  try {
    sdk=['server/index.js','server/stdio.js','types.js'].map(name=>local('@modelcontextprotocol/sdk/'+name));
  } catch {
    throw Error('Для MCP выполните npm install --prefix "$HOME/.local/share/atlas/browser" --ignore-scripts --no-audit @modelcontextprotocol/sdk@1.32.2');
  }
  const [{Server},{StdioServerTransport},{ListToolsRequestSchema,CallToolRequestSchema}]=sdk;
  const server=new Server({name:'atlas-browser',version:'1.0.0'},{capabilities:{tools:{}}});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[tool.spec]}));
  server.setRequestHandler(CallToolRequestSchema,async({params},{signal})=>tool.call(params,signal));
  const finished=new Promise(resolve=>{ server.onclose=resolve; });
  process.stdin.once('end',()=>void server.close());
  await server.connect(new StdioServerTransport());
  await finished;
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
  if (args.length===1 && ['doctor','install'].includes(action)) {
    try { result=await (action==='doctor'?browserDoctor():installBrowser()); }
    catch (error) {
      result={ready:false,reason:error.message==='checksum_mismatch'?'checksum_mismatch':
        error.code==='ENOENT'?'missing_installer_tool':'install_failed'};
    }
  } else if (action==='search' && value || action==='open' && args.length===2) {
    const session=createBrowser();
    try {
      result=await session.run(action==='search'?{action,query:value,engine:option??'web'}:{action,url:value});
    } finally { await session.close(); }
  } else throw Error(usage);
  const tips={
    linux_x64_bubblewrap_required:'Нужны Linux x64 или WSL и bubblewrap.',
    install_required:'Выполните browser install из того же приложения. Загрузка около 130 МБ.',
    missing_installer_tool:'Проверьте curl, tar и unzip.',
    checksum_mismatch:'Загрузка повреждена. Установка отменена.',
    install_failed:'Проверьте интернет, права на каталог и свободное место.',
    launch_failed:'Проверьте bubblewrap, системные библиотеки Chromium и доступ к пространствам имён Linux.',
    rate_limited:'Поисковик ограничил частоту запросов. Можно открыть известный адрес напрямую.',
    search_unavailable:'Поиск недоступен. Проверьте другой источник или откройте публичную ссылку напрямую.'
  };
  if (result.ok===false || result.ready===false) {
    process.exitCode=1;
    result.hint=tips[result.reason]??usage;
  }
  // CLI output is structured data, including any untrusted terminal control characters.
  console.log(JSON.stringify(result,null,2));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  browserCli(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1;});
