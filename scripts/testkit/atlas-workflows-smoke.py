#!/usr/bin/env python3
"""Synthetic workflow integration: python atlas-workflows-smoke.py /absolute/path/to/social-mcp-hub."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

hub_dir = Path(sys.argv[1]) if len(sys.argv) == 2 else None
if not hub_dir or not hub_dir.is_absolute() or not (hub_dir / 'gateway.py').is_file():
    sys.exit('Usage: python scripts/testkit/atlas-workflows-smoke.py /absolute/path/to/social-mcp-hub')
sys.path.insert(0, str(hub_dir))
from aiohttp.test_utils import TestServer
from mcp.types import CallToolResult, ListToolsResult, TextContent, Tool
from gateway import Gateway
from profile_catalog import create_reader


async def main():
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        config = home / '.config/social-mcp-hub'
        config.mkdir(parents=True)
        settings = {'servers': {'telegram': {}}, 'accounts': {'telegram': 'synthetic'}}
        (config / 'gateway.json').write_text(json.dumps(settings))
        create_reader(config, 'telegram')
        bridge = home / '.local/bin/social-mcp-hub-bridge'
        bridge.parent.mkdir(parents=True)
        shutil.copyfile(hub_dir / 'scripts/social-mcp-hub-bridge.mjs', bridge)
        bridge.chmod(0o700)
        env = {'HOME': str(home), 'PATH': os.environ['PATH']}
        async def connector_call(name, args):
            if name == 'list_chats':
                text = '101: Project; 202: Personal'
            else:
                assert name == 'get_messages' and args == {'chat_id': 101}
                text = 'Synthetic: Alex will prepare the report tomorrow; waiting for Sam to review.'
            return CallToolResult(content=[TextContent(type='text', text=text)])

        session = SimpleNamespace(status='connected', tool_names={'list_chats', 'get_messages', 'send_message'},
            list_tools=AsyncMock(return_value=ListToolsResult(tools=[
                Tool(name='list_chats', inputSchema={'type': 'object'}),
                Tool(name='get_messages', inputSchema={'type': 'object'}),
                Tool(name='send_message', inputSchema={'type': 'object'})])),
            call_tool=AsyncMock(side_effect=connector_call))
        accounts = SimpleNamespace(lock=asyncio.Lock(), settings=settings)

        def server(port=None):
            gateway = Gateway('g' * 40, {'telegram': session}, accounts, profile_dir=config,
                              journal_path=home / 'events.jsonl')
            return TestServer(gateway.app(), host='127.0.0.1', port=port)

        first = server()
        await first.start_server()
        port = first.port
        try:
            setup = await asyncio.create_subprocess_exec('node', str(Path(__file__).resolve().parents[1] / 'setup-atlas.mjs'), 'assistant',
                '--hub-reader', '--hub-port', str(port), '--apply', env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            out, err = await setup.communicate()
            if setup.returncode:
                raise RuntimeError(f'Atlas setup failed: {(out + err).decode()}')
            client = json.loads((home / '.config/road-map-journal/atlas/hub-reader.json').read_text())

            async def exercise():
                proc = await asyncio.create_subprocess_exec(client['command'], *client['args'],
                    env={**env, **client['env']}, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
                async def call(name, **args):
                    request = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                               'params': {'name': name, 'arguments': args}}
                    proc.stdin.write((json.dumps(request) + '\n').encode())
                    await proc.stdin.drain()
                    return json.loads(await asyncio.wait_for(proc.stdout.readline(), 10))
                def data(reply):
                    return json.loads(reply['result']['content'][0]['text'])
                try:
                    chats = data(await call('search', query='chats'))[0]['id']
                    listed = await call('call', id=chats, arguments={})
                    assert '101: Project; 202: Personal' in listed['result']['content'][0]['text']
                    assert data(await call('search', query='daily'))[0]['id'] == 'skill:daily'
                    assert data(await call('describe', id='skill:daily'))['instructions']
                    key = data(await call('search', query='history'))[0]['id']
                    assert key == 'tool:telegram-get_messages'
                    assert data(await call('describe', id=key))['name'] == 'telegram-get_messages'
                    result = await call('call', id=key, arguments={'chat_id': 101})
                    message = result['result']['content'][0]['text']
                    assert 'Alex will prepare the report tomorrow' in message
                    assert 'waiting for Sam to review' in message
                    assert data(await call('search', query='send')) == []
                    denied = await call('call', id='tool:telegram-send_message', arguments={'chat_id': 'me', 'message': 'draft'})
                    assert denied['error']['code'] == -32602
                finally:
                    proc.stdin.close()
                    await asyncio.wait_for(proc.wait(), 10)
                assert proc.returncode == 0

            await exercise()
            await first.close()
            second = server(port)
            await second.start_server()
            try:
                await exercise()
            finally:
                await second.close()
            assert session.call_tool.await_count == 4
            session.call_tool.assert_any_await('get_messages', {'chat_id': 101})
            assert all(call.args[0] != 'send_message' for call in session.call_tool.await_args_list)
            print('Atlas workflow reader passed: selected chat, read-only access, restart and replay')
        finally:
            await first.close()


asyncio.run(main())
