import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from codex_model import CodexModel, EFFORT, MODEL, MODEL_LABEL


class ModelIdentityTest(unittest.TestCase):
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
