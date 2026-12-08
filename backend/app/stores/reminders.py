"""The same tested natural-language appointment parser, with an explicit user timezone."""

from datetime import UTC, datetime
import json
import os
import shutil
import subprocess
from app.core.config import ROOT


def parse(text, instant, timezone):
    if len(text) > 320 or not any(k in text for k in ("问我", "提醒我", "问问我", "回访问我")):
        return None
    node = shutil.which("node", path="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    if not node:
        return None
    file = ROOT / "integrations/companion/reminder.mjs"
    try:
        proc = subprocess.run(
            [node, str(file)],
            input=json.dumps([text, int(instant.timestamp() * 1000)]).encode(),
            capture_output=True,
            check=True,
            timeout=2,
            env={"PATH": os.defpath, "TZ": timezone},
        )
        data = json.loads(proc.stdout)
        if data and "due" in data:
            return datetime.fromtimestamp(data["due"] / 1000, UTC), data["question"]
    except (ValueError, subprocess.SubprocessError, OSError):
        return None
    return None
