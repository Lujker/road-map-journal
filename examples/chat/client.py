#!/usr/bin/env python3
"""Private Telegram and terminal transports for the same conversation engine."""
import argparse
import os
import sqlite3
from contextlib import closing
import sys

from telegram import run as run_telegram
from tui import run as run_tui
from engine import Engine
from worker import bind_project
from codex_model import CodexModel


ADAPTERS = {'telegram': run_telegram, 'tui': run_tui}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db', required=True, help='SQLite database path shared by both interfaces')
    parser.add_argument('--project', required=True, help='project directory')
    parser.add_argument('--conversation', default='owner', help='shared conversation ID')
    parser.add_argument('--personal', action='store_true', help='use personal Codex configuration and user permissions')
    parser.add_argument('mode', choices=[*ADAPTERS, 'status'])
    args = parser.parse_args()
    if args.mode == 'status':
        bind_project(args.db, args.project)
        with closing(sqlite3.connect(args.db)) as db, db:
            try:
                rows = db.execute("SELECT update_id, status FROM telegram_inbox WHERE status IN ('unknown', 'sending') ORDER BY update_id").fetchall()
            except sqlite3.OperationalError as exc:
                if 'no such table' not in str(exc):
                    raise
                rows = []
            for update_id, status in rows:
                print(f'{update_id}: {"unknown" if status == "sending" else status}')
            if not rows:
                print('No unknown Telegram deliveries')
        return
    engine = Engine(args.db, args.project, CodexModel(personal=args.personal))
    try:
        ADAPTERS[args.mode](engine, args.conversation)
    except KeyboardInterrupt:
        return 0
    except (OSError, ValueError, RuntimeError) as exc:
        print(str(exc) if isinstance(exc, (ValueError, RuntimeError)) else
              'Ошибка соединения. Повторите запуск для восстановления.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
