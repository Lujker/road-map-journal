"""Model-free liveness probe for a scheduler independent of the Telegram process."""
import json
from pathlib import Path
import sys
import time


def check(db, now):
    try:
        data = json.loads(Path(str(db) + '.telegram-health.json').read_text(encoding='utf-8'))
        if data['state'] == 'online' and 0 <= now - data['last_poll'] <= 150:
            return 0
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return 1


if __name__ == '__main__':
    if check(sys.argv[1], time.time()):
        sys.exit('Telegram unavailable or polling stale. Check roadctl doctor and the chat service.')
