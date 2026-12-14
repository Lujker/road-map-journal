"""Read-only Codex worker. Only the supervisor's routine gets a result."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main(model):
    board = os.environ['ROADCTL_ROUTINE_BOARD']
    agent = os.environ['ROADCTL_ROUTINE_AGENT']
    rid = os.environ['ROADCTL_ROUTINE_ID']
    run = os.environ['ROADCTL_RUN_ID']
    instructions = sys.stdin.read().partition('\nFinish with:')[0]
    instructions += ('\nPerform only the scheduled check. You may read files. Do not write, publish, '
                     'start other agents or send messages. If more is needed, escalate. '
                     'Summarize in Russian without secrets. The runner records your result.')
    with tempfile.TemporaryDirectory() as tmp:
        schema, output = Path(tmp, 'schema.json'), Path(tmp, 'result.json')
        schema.write_text(json.dumps({
            'type': 'object', 'additionalProperties': False, 'required': ['result', 'summary'],
            'properties': {'result': {'type': 'string', 'enum': ['ok', 'failed', 'escalated']},
                           'summary': {'type': 'string'}},
        }))
        subprocess.run(['codex', '-a', 'never', 'exec', '--ignore-user-config', '--ignore-rules',
                        '--disable', 'apps', '--sandbox', 'read-only', '--skip-git-repo-check',
                        '-m', model, '--output-schema', schema, '-o', output, '-'],
                       input=instructions, encoding='utf-8', check=True, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL)
        report = json.loads(output.read_text(encoding='utf-8'))
    summary = ' '.join(report['summary'].split())
    if not summary or summary.startswith('--') or report['result'] not in ('ok', 'failed', 'escalated'):
        raise ValueError('invalid routine report')
    subprocess.run(['roadctl', 'routine', 'done', rid, '--board', board, '--run', run,
                    '--as', agent, '--result', report['result'], '--did', summary[:500]], check=True)


if __name__ == '__main__':
    main(sys.argv[1])
