#!/usr/bin/env python3
"""Optional first-run integration: python atlas-hub-smoke.py /absolute/path/to/social-mcp-hub."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

scoped = sys.argv[2:] == ['--scoped']
hub_dir = Path(sys.argv[1]) if len(sys.argv) == 2 or scoped else None
if not hub_dir or not hub_dir.is_absolute() or not (hub_dir / 'gateway.py').is_file():
    sys.exit('Usage: python scripts/testkit/atlas-hub-smoke.py /absolute/path/to/social-mcp-hub [--scoped]')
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
        create_reader(config, 'telegram', **({'chat_id': -123} if scoped else {}))
        bridge = home / '.local/bin/social-mcp-hub-bridge'
        bridge.parent.mkdir(parents=True)
        shutil.copyfile(hub_dir / 'scripts/social-mcp-hub-bridge.mjs', bridge)
        bridge.chmod(0o700)
        env = {'HOME': str(home), 'PATH': os.environ['PATH']}
        session = SimpleNamespace(status='connected', tool_names={'get_messages', 'send_message'},
            list_tools=AsyncMock(return_value=ListToolsResult(tools=[
                Tool(name='get_messages', inputSchema={'type': 'object'}),
                Tool(name='send_message', inputSchema={'type': 'object'})])),
            call_tool=AsyncMock(return_value=CallToolResult(content=[
                TextContent(type='text', text='Synthetic assignment: prepare a report tomorrow')])))
        if scoped:
            session.tool_names.add('social_chat_page')
            session.call_tool.return_value = CallToolResult(content=[], structuredContent={
                'chat_id': -123, 'messages': [{'id': 1, 'out': False, 'time': 42, 'text': 'Synthetic assignment'}]})
        accounts = SimpleNamespace(lock=asyncio.Lock(), settings=settings, core=True)

        def server(port=None):
            gateway = Gateway('g' * 40, {'telegram': session}, accounts, profile_dir=config,
                              journal_path=home / 'events.jsonl')
            return TestServer(gateway.app(), host='127.0.0.1', port=port)

        first = server()
        await first.start_server()
        port = first.port
        try:
            atlas = str(Path(__file__).resolve().parents[2] / 'atlas')
            setup = await asyncio.create_subprocess_exec(atlas, 'assistant',
                '--hub-reader', '--hub-port', str(port), '--apply', env=env,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            out, err = await setup.communicate()
            if setup.returncode:
                raise RuntimeError(f'Atlas setup failed: {(out + err).decode()}')
            async def register(*args):
                proc = await asyncio.create_subprocess_exec(atlas, 'connect', 'openclaw', '--reader', '--apply',
                    *args, env=env, stdout=asyncio.subprocess.PIPE)
                output, _ = await proc.communicate()
                assert proc.returncode == 0
                return json.loads(output)['action']

            assert await register() == 'add'
            assert await register() == 'unchanged'
            settings = home / '.openclaw/openclaw.json'
            client = json.loads(settings.read_text())['mcp']['servers']['atlas-reader']
            assert client == json.loads((home / '.config/road-map-journal/atlas/hub-reader.json').read_text())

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
                    assert data(await call('search', query='daily'))[0]['id'] == 'skill:daily'
                    assert data(await call('describe', id='skill:daily'))['instructions']
                    key = data(await call('search', query='history'))[0]['id']
                    expected = 'telegram-chat_events' if scoped else 'telegram-get_messages'
                    assert key == 'tool:' + expected
                    assert data(await call('describe', id=key))['name'] == expected
                    if scoped:
                        denied = await call('call', id=key, arguments={'chat_id': -124})
                        assert denied['error']['code'] == -32602
                    result = await call('call', id=key, arguments={} if scoped else {'chat_id': 1})
                    if scoped:
                        assert data(result)['next_after_id'] == 1
                        assert data(result)['events'][0]['id'] == '1'
                    assert 'Synthetic assignment' in result['result']['content'][0]['text']
                    assert data(await call('search', query='send')) == []
                    denied = await call('call', id='tool:telegram-send_message', arguments={'chat_id': 'me', 'message': 'draft'})
                    assert denied['error']['code'] == -32602
                finally:
                    proc.stdin.close()
                    await asyncio.wait_for(proc.wait(), 10)
                assert proc.returncode == 0
                return data(result) if scoped else result['result']

            page = await exercise()
            await first.close()
            second = server(port)
            await second.start_server()
            try:
                assert await exercise() == page
            finally:
                await second.close()
            assert await register('--undo') == 'undo'
            assert not settings.exists()
            assert session.call_tool.await_count == 2
            if scoped:
                session.call_tool.assert_any_await('social_chat_page', {'chat_id': -123})
            else:
                session.call_tool.assert_any_await('get_messages', {'chat_id': 1})
            print('Atlas Hub reader smoke passed, including gateway restart')
        finally:
            await first.close()


asyncio.run(main())
