import json
import subprocess
import sqlite3
import tempfile
import threading
import sys
import os
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from codex_model import CodexCancelled, CodexModel, EFFORT, MODEL, MODEL_LABEL
from engine import Engine


class ModelIdentityTest(unittest.TestCase):
    def test_personal_uses_normal_config_and_treats_output_as_text(self):
        session = str(uuid4())
        def run(argv, prompt, env):
            self.assertNotIn('--ignore-user-config', argv)
            self.assertNotIn('--ignore-rules', argv)
            self.assertEqual(argv[argv.index('-m') + 1], MODEL)
            self.assertNotIn('-s', argv)
            self.assertNotIn('-a', argv)
            self.assertNotIn('TELEGRAM_BOT_TOKEN', env)
            self.assertNotIn('CREDENTIALS_DIRECTORY', env)
            Path(argv[argv.index('-o') + 1]).write_text('{"action":"confirm"}')
            return [{'type': 'thread.started', 'thread_id': session}]
        with patch.dict('os.environ', {'TELEGRAM_BOT_TOKEN': 'secret', 'CREDENTIALS_DIRECTORY': '/secret'}), patch.object(CodexModel, '_personal_events', side_effect=run):
            result, _ = CodexModel(personal=True)('hello', {}, None)
        self.assertEqual(result, {'action': 'reply', 'reply': '{"action":"confirm"}'})

    def test_personal_streams_safe_activity_and_cancels(self):
        model = CodexModel(personal=True)
        model.cancel_event = threading.Event()
        labels = []
        def progress(label):
            labels.append(label)
            if 'агента' in label:
                model.cancel_event.set()
        model.progress = progress
        script = """import json, time
print(json.dumps({'type': 'item.started', 'item': {'type': 'command_execution', 'command': 'SECRET'}}), flush=True)
print(json.dumps({'type': 'item.started', 'item': {'type': 'collab_tool_call', 'tool': 'spawn_agent', 'model': 'gpt-test', 'prompt': 'SECRET'}}), flush=True)
time.sleep(30)
"""
        with self.assertRaises(CodexCancelled):
            model._personal_events([sys.executable, '-c', script], '', {})
        self.assertEqual(len(labels), 2)
        self.assertIn('gpt-test', labels[-1])
        self.assertTrue(all('SECRET' not in label for label in labels))

    def test_cancel_kills_descendant_that_ignores_term(self):
        model = CodexModel(personal=True)
        model.cancel_event = threading.Event()
        model.progress = lambda _: model.cancel_event.set()
        with tempfile.TemporaryDirectory() as directory:
            pidfile = str(Path(directory) / 'pid')
            child = "import os, signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); open(sys.argv[1], 'w').write(str(os.getpid())); time.sleep(30)"
            script = """import json, os, subprocess, sys, time
subprocess.Popen([sys.executable, '-c', sys.argv[2], sys.argv[1]])
while not os.path.exists(sys.argv[1]): time.sleep(.01)
print(json.dumps({'type': 'item.started', 'item': {'type': 'command_execution'}}), flush=True)
time.sleep(30)
"""
            with self.assertRaises(CodexCancelled):
                model._personal_events([sys.executable, '-c', script, pidfile, child], '', {})
            pid = int(Path(pidfile).read_text())
            for _ in range(100):
                stat = Path(f'/proc/{pid}/stat')
                if not stat.exists() or stat.read_text().split()[2] == 'Z':
                    break
                time.sleep(.01)
            else:
                os.kill(pid, 9)
                self.fail('descendant survived cancellation')

    def test_oversized_and_malformed_events_are_skipped(self):
        model = CodexModel(personal=True)
        script = """import json
print('x' * 1100000)
print('{bad')
print(json.dumps({'type': 'thread.started', 'thread_id': 'ok'}))
"""
        events = model._personal_events([sys.executable, '-c', script], '', {})
        self.assertEqual(events, [{'type': 'thread.started', 'thread_id': 'ok'}])

    def test_progress_exception_propagates(self):
        model = CodexModel(personal=True)
        def fail(_):
            raise ValueError('callback failure')
        model.progress = fail
        script = "print('{\"type\":\"item.started\",\"item\":{\"type\":\"command_execution\"}}', flush=True)"
        with self.assertRaisesRegex(ValueError, 'callback failure'):
            model._personal_events([sys.executable, '-c', script], '', {})

    def test_personal_summary_remains_restricted(self):
        session = str(uuid4())
        def run(argv, **kwargs):
            self.assertEqual(kwargs['timeout'], 180)
            self.assertIn('--ignore-user-config', argv)
            self.assertIn('read-only', argv)
            self.assertIn('shell_tool', argv)
            Path(argv[argv.index('-o') + 1]).write_text('{"action":"reply","reply":"{}"}')
            return subprocess.CompletedProcess(argv, 0, json.dumps({'type': 'thread.started', 'thread_id': session}))
        with patch('codex_model.subprocess.run', side_effect=run):
            CodexModel(personal=True).summarize('summary', {}, session)

    def test_usage_covers_handoff_and_reads_with_missing_cache_unknown(self):
        session, fresh = str(uuid4()), str(uuid4())
        responses = [
            ({'action': 'reply', 'reply': 'one'}, session, {'input_tokens': 10, 'cached_input_tokens': 4, 'output_tokens': 2}),
            ({'action': 'reply', 'reply': json.dumps({'goal': 'goal', 'decisions': [], 'open_items': '', 'sources': ''})}, session, {'input_tokens': 20, 'cached_input_tokens': 5, 'output_tokens': 3}),
            ({'action': 'workspace_list', 'path': 'projects'}, fresh, {'input_tokens': 30, 'output_tokens': 4}),
            ({'action': 'reply', 'reply': 'done'}, fresh, {'input_tokens': 40, 'cached_input_tokens': 7, 'output_tokens': 5}),
        ]

        def run(argv, **kwargs):
            reply, native, usage = responses.pop(0)
            Path(argv[argv.index('-o') + 1]).write_text(json.dumps(reply))
            events = [{'type': 'thread.started', 'thread_id': native}, {'type': 'turn.completed', 'usage': usage}]
            return subprocess.CompletedProcess(argv, 0, '\n'.join(map(json.dumps, events)))

        with tempfile.TemporaryDirectory() as directory, patch('codex_model.subprocess.run', side_effect=run), patch('continuity.TURN_LIMIT', 1), patch('engine.lookup', return_value=[]):
            db = str(Path(directory) / 'db')
            engine = Engine(db, directory, CodexModel())
            engine._road = lambda *args: []
            engine.handle('tui', 'owner', '1', 'hello', 'source:1')
            engine.handle('tui', 'owner', '2', 'next', 'source:2')
            with sqlite3.connect(db) as connection:
                rows = connection.execute('SELECT mode,basis FROM session_transitions ORDER BY rowid').fetchall()
            self.assertEqual(json.loads(rows[0][1])['usage'], {'input_tokens': 10, 'cached_input_tokens': 4, 'output_tokens': 2})
            self.assertEqual(rows[1][0], 'handoff')
            self.assertEqual(json.loads(rows[1][1])['usage'], {'input_tokens': 90, 'cached_input_tokens': None, 'output_tokens': 12})

    def test_new_and_resumed_calls_use_displayed_profile(self):
        session = str(uuid4())

        def run(argv, **kwargs):
            self.assertEqual(argv[argv.index('-m') + 1], MODEL)
            self.assertIn(f'model_reasoning_effort="{EFFORT}"', argv)
            Path(argv[argv.index('-o') + 1]).write_text('{"action":"reply","reply":"OK"}')
            return subprocess.CompletedProcess(argv, 0, json.dumps({'type': 'thread.started', 'thread_id': session}))

        self.assertIn(MODEL, MODEL_LABEL)
        self.assertIn(EFFORT, MODEL_LABEL)
        with patch('codex_model.subprocess.run', side_effect=run) as execute:
            for current in (None, session):
                CodexModel()('hello', {}, current)
                self.assertEqual('resume' in execute.call_args.args[0], bool(current))
