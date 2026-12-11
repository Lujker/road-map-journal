import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import worker


class WorkerTest(unittest.TestCase):
    def test_receipt_requires_exact_source_and_is_assignment_bound(self):
        item = {'executor': 'fixture-worker', 'accepted': {'as': 'dsh'}, 'runs': [{'run_id': 'r-1', 'outcome': 'started'}], 'instructions': [{'source': 'telegram:42', 'text': 'Use the blue fixture'}]}
        with tempfile.TemporaryDirectory() as d, patch('worker.subprocess.run') as road, patch.dict('os.environ', {'ROADCTL_REGISTRY': str(Path(d) / 'registry.json')}):
            (Path(d) / 'registry.json').write_text(json.dumps({'agents': {'fixture-worker': {'host': 'dsh'}}}))
            road.return_value.stdout = json.dumps(item)
            db = str(Path(d) / 'chat.db')
            answer = {'received_source': 'telegram:42', 'result': 'Checked fixture', 'basis': 'read fixture'}
            calls = []
            def invoke(_):
                calls.append(1)
                return json.dumps(answer)
            worker.execute(db, d, 'a-one', 'work', 'r-1', invoke)
            worker.execute(db, d, 'a-one', 'work', 'r-1', invoke)
            self.assertEqual(len(calls), 1)
            self.assertEqual(len(worker.status(db, 'a-one')), 1)
            self.assertEqual(worker.status(db, 'a-one')[0]['source'], 'telegram:42')
            self.assertEqual(worker.status(db, 'a-two'), [])
            answer['received_source'] = 'telegram:other'
            with self.assertRaises(ValueError):
                worker.execute(db, d, 'a-one', 'work', 'r-2', lambda _: json.dumps(answer))
            item['runs'].append({'run_id': 'r-2', 'outcome': 'started'})
            road.return_value.stdout = json.dumps(item)
            with self.assertRaises(ValueError):
                worker.execute(db, d, 'a-one', 'work', 'r-2', lambda _: json.dumps(answer))
            self.assertEqual(len(worker.status(db, 'a-one')), 1)
            with self.assertRaisesRegex(ValueError, 'outcome unknown'):
                worker.execute(db, d, 'a-one', 'work', 'r-2', invoke)
            with self.assertRaises(ValueError):
                worker.bind_project(db, d + '-other')

    def test_selects_assignment_from_supervisor_run(self):
        item = {'id': 'a-one', 'executor': 'fixture-worker', 'runs': [{'run_id': 'r-1', 'outcome': 'started'}]}
        with tempfile.TemporaryDirectory() as d, patch('worker.subprocess.run') as road, patch.dict('os.environ', {'ROADCTL_REGISTRY': str(Path(d) / 'registry.json')}):
            (Path(d) / 'registry.json').write_text(json.dumps({'agents': {'fixture-worker': {'host': 'dsh'}}}))
            road.side_effect = lambda args, **kw: type('Result', (), {'stdout': json.dumps([item] if 'list' in args else item)})()
            answer = {'received_source': None, 'result': 'Read it', 'basis': 'fixture'}
            worker.execute(str(Path(d) / 'db'), d, None, 'work', 'r-1', lambda _: json.dumps(answer))
            self.assertEqual(worker.status(str(Path(d) / 'db'), 'a-one')[0]['result'], 'Read it')


if __name__ == '__main__':
    unittest.main()
