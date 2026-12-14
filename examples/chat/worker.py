"""DSH worker adapter for an existing roadctl supervised card launch.

Configure this as the local conductor template; it does not start or admit work.
"""
import argparse
import json
import os
import sqlite3
from contextlib import closing
import subprocess
import sys
import time
from pathlib import Path


CLI = Path(__file__).resolve().parents[2] / 'scripts' / 'roadctl.mjs'


def bind_project(db, project):
    project = str(Path(project).resolve())
    with closing(sqlite3.connect(db)) as c, c:
        c.execute('CREATE TABLE IF NOT EXISTS chat_project (id INTEGER PRIMARY KEY CHECK(id=1), project TEXT NOT NULL)')
        c.execute('INSERT OR IGNORE INTO chat_project VALUES (1, ?)', (project,))
        if c.execute('SELECT project FROM chat_project').fetchone()[0] != project:
            raise ValueError('chat database belongs to another project')
    return project


def status(db, assignment_id):
    with closing(sqlite3.connect(db)) as c, c:
        c.execute('CREATE TABLE IF NOT EXISTS worker_receipts (assignment TEXT, run TEXT, source TEXT, instruction TEXT, result TEXT, basis TEXT, PRIMARY KEY (assignment, run, source))')
        rows = c.execute('SELECT run,source,instruction,result,basis FROM worker_receipts WHERE assignment=? ORDER BY rowid', (assignment_id,)).fetchall()
    return [dict(zip(('run', 'source', 'instruction', 'result', 'basis'), row)) for row in rows]


def execute(db, project, assignment_id, prompt, run_id, invoke=None):
    project = bind_project(db, project)
    if not run_id:
        raise ValueError('worker requires a supervisor run id')
    if assignment_id is None:
        for _ in range(20):
            result = subprocess.run(['node', str(CLI), 'assignment', 'list'], cwd=project, text=True, capture_output=True, check=True)
            matches = [item['id'] for item in json.loads(result.stdout) if any(run.get('run_id') == run_id for run in item.get('runs', []))]
            if len(matches) == 1:
                assignment_id = matches[0]
                break
            if len(matches) > 1:
                raise ValueError('supervisor run matches more than one assignment')
            time.sleep(0.1)
        else:
            raise ValueError('no assignment-bound supervisor start for this run')
    status(db, assignment_id)
    with closing(sqlite3.connect(db, timeout=30)) as c, c:
        c.execute('CREATE TABLE IF NOT EXISTS worker_jobs (assignment TEXT, run TEXT, response TEXT, PRIMARY KEY (assignment, run))')
        row = c.execute('SELECT response FROM worker_jobs WHERE assignment=? AND run=?', (assignment_id, run_id)).fetchone()
        if row:
            if row[0] is None:
                raise ValueError('worker outcome unknown; inspect before retrying')
            return json.loads(row[0])
    for _ in range(20):
        result = subprocess.run(['node', str(CLI), 'assignment', 'show', assignment_id], cwd=project, text=True, capture_output=True, check=True)
        item = json.loads(result.stdout)
        registry = Path(os.environ.get('ROADCTL_REGISTRY', Path(os.environ.get('ROADCTL_WORKSPACE', Path.home() / 'projects' / 'agent-workspace')) / 'agents' / 'registry.json'))
        if json.loads(registry.read_text()).get('agents', {}).get(item.get('executor'), {}).get('host') != 'dsh':
            raise ValueError('assignment is not for a DSH executor')
        if any(run.get('run_id') == run_id and run.get('outcome') == 'started' for run in item.get('runs', [])):
            break
        time.sleep(0.1)
    else:
        raise ValueError('no assignment-bound supervisor start for this run')
    instruction = (item.get('instructions') or ([item['instruction']] if item.get('instruction') else []))
    instruction = instruction[-1] if instruction else None
    if invoke is None:
        def invoke(message):
            return subprocess.run(['dsh', '--profile', 'headless', '-'], cwd=project, input=message, text=True, capture_output=True, check=True).stdout
    with closing(sqlite3.connect(db, timeout=30)) as c, c:
        c.execute('BEGIN IMMEDIATE')
        row = c.execute('SELECT response FROM worker_jobs WHERE assignment=? AND run=?', (assignment_id, run_id)).fetchone()
        if row:
            if row[0] is None:
                raise ValueError('worker outcome unknown; inspect before retrying')
            return json.loads(row[0])
        c.execute('INSERT INTO worker_jobs VALUES (?,?,NULL)', (assignment_id, run_id))
    message = prompt + '\nAssignment data: ' + json.dumps(item, ensure_ascii=False) + '''
At the end, output only JSON with keys received_source, result, basis. received_source must be the exact source of the owner instruction you received, or null if none. result and basis must describe what you actually did and the evidence; do not claim checks not performed.
'''
    answer = json.loads(invoke(message).strip())
    source = instruction['source'] if instruction else ''
    if answer.get('received_source') != (source or None) or not all(isinstance(answer.get(k), str) and answer[k].strip() for k in ('result', 'basis')):
        raise ValueError('worker response lacks exact instruction acknowledgement or result evidence')
    with closing(sqlite3.connect(db)) as c, c:
        c.execute('INSERT INTO worker_receipts VALUES (?,?,?,?,?,?)', (assignment_id, run_id, source, instruction['text'] if instruction else '', answer['result'], answer['basis']))
        c.execute('UPDATE worker_jobs SET response=? WHERE assignment=? AND run=?', (json.dumps(answer, ensure_ascii=False), assignment_id, run_id))
    return answer


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--db', required=True)
    parser.add_argument('--project', required=True)
    parser.add_argument('--assignment')
    args = parser.parse_args()
    answer = execute(args.db, args.project, args.assignment, sys.stdin.read(), os.environ.get('ROADCTL_RUN_ID'))
    print(json.dumps(answer, ensure_ascii=False))


if __name__ == '__main__':
    main()
