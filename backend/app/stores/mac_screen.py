"""Manual capture of a bounded main-display rectangle through the original Mac capture adapter."""

import ctypes
import json
import os
import shutil
import subprocess
import sys
import tempfile
from app.core.config import ROOT


class Point(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class Rect(ctypes.Structure):
    _fields_ = [("origin", Point), ("size", Point)]


class LocalScreen:
    def status(self):
        if sys.platform != "darwin":
            return {"supported": False, "permitted": False}
        cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
        cg.CGPreflightScreenCaptureAccess.restype = ctypes.c_bool
        cg.CGMainDisplayID.restype = ctypes.c_uint32
        cg.CGDisplayBounds.argtypes = [ctypes.c_uint32]
        cg.CGDisplayBounds.restype = Rect
        bounds = cg.CGDisplayBounds(cg.CGMainDisplayID())
        return {
            "supported": True,
            "permitted": bool(cg.CGPreflightScreenCaptureAccess()),
            "width": int(bounds.size.x),
            "height": int(bounds.size.y),
        }

    def capture(self, opts):
        status = self.status()
        if not status["permitted"]:
            raise ValueError("macOS 尚未允许当前服务录屏")
        if opts.x + opts.width > status["width"] or opts.y + opts.height > status["height"]:
            raise ValueError("区域超出主屏范围")
        node = shutil.which("node", path="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
        if not node:
            raise ValueError("本机缺少截图工具所需的 Node.js")
        try:
            with tempfile.TemporaryDirectory(prefix="fish-preview-") as tmp:
                cmd = [node, str(ROOT / "integrations/companion/screen.mjs")]
                raw = subprocess.run(
                    cmd,
                    input=json.dumps(
                        {"region": [opts.x, opts.y, opts.width, opts.height], "tmp": tmp}
                    ).encode(),
                    capture_output=True,
                    timeout=22,
                    check=True,
                    env={"PATH": os.defpath},
                )
                return json.loads(raw.stdout)
        except (OSError, subprocess.SubprocessError, ValueError):
            raise ValueError("本机截图失败，请核对录屏权限和所选区域") from None
