"""Run the original portable encryption codec locally without exposing passwords in argv."""

import json
import os
import shutil
import subprocess
from app.core.memory_assets import ROOT


from app.schemas.memory import ArchiveError


def codec(op, **data):
    node = shutil.which("node", path="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    if not node:
        raise ArchiveError("记忆加密工具需要本机 Node.js")
    try:
        result = subprocess.run(
            [node, str(ROOT / "integrations/memory/codec.mjs")],
            input=json.dumps(dict(op=op, **data)).encode(),
            capture_output=True,
            timeout=25,
            env={"PATH": os.defpath, "NODE_NO_WARNINGS": "1"},
            check=True,
        )
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        raise ArchiveError("无法验证加密文件、密码或数据格式") from None
