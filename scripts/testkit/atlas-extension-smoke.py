"""Exercise the optional example using the same SDK as the Hub. No live client."""
import asyncio
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def check(home):
    root = Path(__file__).resolve().parents[2]
    env = {'HOME': str(home), 'PATH': os.environ['PATH']}
    launcher = home / '.local/bin/stock-mcp'
    launcher.parent.mkdir(parents=True)
    for directory in (launcher.parent, launcher.parent.parent):
        directory.chmod(0o700)
    command = shlex.join([sys.executable, str(root / 'examples/extensions/stock.py')])
    launcher.write_text('#!/bin/sh\nexec ' + command + '\n')
    launcher.chmod(0o700)

    def atlas(*args):
        return json.loads(subprocess.check_output([root / 'atlas', *args], env=env))

    atlas('assistant', '--apply')
    args = ('connect', 'openclaw', '--extension', 'stock')
    config = home / '.openclaw/openclaw.json'
    assert atlas(*args, '--tool', 'lookup_stock')['mode'] == 'preview' and not config.exists()
    atlas(*args, '--tool', 'lookup_stock', '--apply')
    entry = json.loads(config.read_text())['mcp']['servers']['atlas-ext-stock']
    params = StdioServerParameters(command=entry['command'], env=env)
    async with stdio_client(params) as streams, ClientSession(*streams) as client:
        await client.initialize()
        assert [t.name for t in (await client.list_tools()).tools] == entry['toolFilter']['include'] == ['lookup_stock']
        for sku, units in [('PEN', 12), ('PAD', 0), ('unknown', None)]:
            result = await client.call_tool('lookup_stock', {'sku': sku})
            assert not result.is_error and result.structured_content == {'units': units}, result
    atlas(*args, '--undo', '--apply')
    assert not config.exists()
    print('Custom MCP passed: register, list, lookup, zero, unknown and undo')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as temp:
        asyncio.run(check(Path(temp)))
