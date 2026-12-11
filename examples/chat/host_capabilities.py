"""Names visible to the service account, without MCP addresses or credentials."""
import json
from pathlib import Path
import subprocess


def host_capabilities():
    home = Path.home()
    roots = [home / '.agents/skills', home / '.codex/skills', home / '.codex/skills/.system']
    skills = sorted({entry.parent.name for root in roots for entry in root.glob('*/SKILL.md')})
    try:
        result = subprocess.run(['codex', 'mcp', 'list', '--json'], cwd=home, capture_output=True,
                                check=True, timeout=4)
        servers = [{'name': item['name'], 'enabled': item.get('enabled')}
                   for item in json.loads(result.stdout) if isinstance(item['name'], str)]
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        servers = None
    return {'user_skill_names': skills, 'codex_configured_mcp': servers,
            'scope': 'Local user skills and home Codex config. Null MCP list means unavailable. '
                     'Configuration does not verify connectivity. Chat uses engine actions and has no direct shell or user MCP.'}
