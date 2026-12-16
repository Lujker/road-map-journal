#!/usr/bin/env python3
"""Exercise assignment reply observation with an isolated, mocked Hub Gateway."""
import asyncio
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

hub_dir = Path(sys.argv[1]) if len(sys.argv) == 2 else None
if not hub_dir or not hub_dir.is_absolute() or not (hub_dir / 'gateway.py').is_file():
    sys.exit('Usage: python scripts/testkit/atlas-reply-smoke.py /absolute/path/to/social-mcp-hub')
sys.path.insert(0, str(hub_dir))
from aiohttp.test_utils import TestClient, TestServer
from mcp.types import CallToolResult
from gateway import Gateway
from panel import Panel
from scheduled_tasks import ScheduledTasks

ROOT = Path(__file__).resolve().parents[2]
ROADCTL = ROOT / 'scripts/roadctl.mjs'
REPLY = ROOT / 'examples/observe/hub-reply.mjs'
ASSIGNMENT = 'a-0123456789abcdef0123456789abcdef'
CONTACT = '987654321'
QUESTION = 'synthetic private question violet'
ANSWER = 'synthetic private answer amber'


async def main():
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        board = home / 'project/board'
        cards = board / 'cards'
        cards.mkdir(parents=True)
        (board / 'config.json').write_text(json.dumps({'board_version': 1, 'title': 'Test', 'requires': '0.18.0', 'status_map': {}}))
        card = cards / 'A.md'
        card.write_text('---\nid: A\ntitle: Existing result\nstatus: ready\nas_of: 2026-12-01\n---\n\n## Goal\nResult\n\n## Acceptance\n- [ ] a1: works\n')
        input_file = home / 'assignment.json'
        input_file.write_text(json.dumps({'id': ASSIGNMENT, 'outcome': 'Result', 'cards': ['A'],
                                          'executor': 'worker@home', 'completion': 'criterion a1'}))
        env = {'PATH': os.environ['PATH'], 'HOME': tmp, 'XDG_STATE_HOME': str(home / 'state'),
               'XDG_CONFIG_HOME': str(home / 'config'), 'XDG_CACHE_HOME': str(home / 'cache'),
               'ROADCTL_REGISTRY': str(home / 'none'), 'ROADCTL_NOW': '2026-12-02T08:00:00Z'}

        async def cli(script, *args, data=None):
            proc = await asyncio.create_subprocess_exec('node', str(script), *args, '--board', str(board),
                cwd=home, env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE)
            out, err = await proc.communicate(json.dumps(data).encode() if data is not None else None)
            assert proc.returncode == 0, f'CLI failed: {err.decode()}'
            for private in (CONTACT, QUESTION, ANSWER):
                assert private not in out.decode(), 'private content leaked to CLI stdout'
            return json.loads(out)

        assert (await cli(ROADCTL, 'assignment', 'save', str(input_file), '--by', 'Owner'))['state'] == 'saved'
        assert (await cli(ROADCTL, 'assignment', 'accept', ASSIGNMENT, '--as', 'worker@home'))['state'] == 'accepted'
        connector = SimpleNamespace(status='connected', tool_names={'send_message', 'social_send_private_text', 'social_send_private_text_tracked'},
            call_tool=AsyncMock(return_value=CallToolResult(content=[], structuredContent={'status': 'sent', 'message_id': 44})))
        accounts = SimpleNamespace(lock=asyncio.Lock(), settings={'accounts': {'telegram': 'synthetic-profile'}})
        panel = Panel(home / 'test-password', home / 'state', home / 'journal')
        store = ScheduledTasks(panel.reactions_path)

        async def start():
            gateway = Gateway('ordinary', {'telegram': connector}, accounts, journal_path=home / 'journal',
                              admin_token='owner', reactions=store.reactions, schedules=store, profile_dir=home / 'profile')
            gateway.recover_expectations()
            client = TestClient(TestServer(gateway.app()))
            await client.start_server()
            return gateway, client

        gateway, client = await start()
        try:
            response = await client.post('/mcp', headers={'Authorization': 'Bearer ordinary'}, json={
                'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {
                    'name': 'telegram-send_and_wait', 'arguments': {'user_id': CONTACT, 'text': QUESTION}}})
            assert response.status == 200
            reply = await response.json()
            assert 'result' in reply, reply.get('error', {}).get('code')
            operation = reply['result']['structuredContent']['id']
            connector.call_tool.assert_not_awaited()

            async def observe(*args):
                snapshot = await panel.expectations(SimpleNamespace(method='GET'))
                assert snapshot.status == 200
                return await cli(REPLY, '--assignment', ASSIGNMENT, *args, data=json.loads(snapshot.body))

            linked = await observe('--link', operation)
            assert linked['status'] == 'pending' and linked['changed'] is True
            response = await client.post('/api/sends/decision', headers={'Authorization': 'Bearer owner'},
                                         json={'id': operation, 'decision': 'approve'})
            assert (await response.json())['status'] == 'sent'
            connector.call_tool.assert_awaited_once_with('social_send_private_text_tracked',
                                                          {'chat_id': int(CONTACT), 'message': QUESTION})
            opened = await observe()
            assert opened['status'] == 'open' and opened['changed'] is False
            await client.close()
            gateway, client = await start()
            assert (await observe())['status'] == 'open'
            watch = gateway.expectations
            sent = watch.get(operation)['sent_at']
            when = (datetime.fromisoformat(sent) + timedelta(seconds=30)).isoformat()
            peer = ('synthetic-profile', 'telegram', CONTACT, CONTACT)
            other = watch.inbound(*peer, '45', ANSWER, when, reply_to='unrelated')
            assert other['status'] == 'unmatched'
            assert (await observe('--record'))['changed'] is False
            # A second question in the same chat leaves an unquoted reply ambiguous.
            watch.create('another', *peer, 'Another question')
            watch.delivery('another', 'sent', sent_at=sent, message_id='46')
            assert watch.inbound(*peer, '47', ANSWER, when)['status'] == 'ambiguous'
            uncertain = await observe('--record')
            assert uncertain['status'] == 'ambiguous' and not uncertain['changed']
            event = (*peer, '48', ANSWER, when)
            matched = watch.inbound(*event, reply_to='44')
            assert matched['status'] == 'matched' and matched['expectation_id'] == operation
            recorded = await observe('--record')
            assert recorded['status'] == 'matched' and recorded['changed'] is True
            before = card.read_text()
            repeated = await observe('--record')
            assert repeated['status'] == 'matched' and repeated['changed'] is False
            assert card.read_text() == before
            assert gateway.expectations.inbound(*event, reply_to='44')['expectation_id'] == operation
            response = await client.post('/api/sends/decision', headers={'Authorization': 'Bearer owner'},
                                         json={'id': operation, 'decision': 'approve'})
            assert (await response.json())['status'] == 'stale'
            assert connector.call_tool.await_count == 1
            state = await cli(ROADCTL, 'assignment', 'show', ASSIGNMENT)
            assert state['state'] == 'accepted' and not state['runs']
            assert state['cards_current'][0]['status'] == 'ready'
            assert len(state['cards_current'][0]['journal']) == 2
            for private in (CONTACT, QUESTION, ANSWER):
                assert private not in card.read_text(), 'private content leaked to card'
            print('Assignment reply smoke passed, including gateway restart and replay')
        finally:
            await client.close()


asyncio.run(main())
