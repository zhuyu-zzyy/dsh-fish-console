"""Build the existing AppKit window for the independent host."""

from hashlib import sha256
import os
from pathlib import Path
import subprocess
import tempfile

from app.core.desktop_assets import AVATAR, BACKEND


def native_binary(directory: Path) -> Path:
    source, info = AVATAR / "desktop/FishPet.m", BACKEND / "desktop/Info.plist"
    digest = sha256(
        source.read_bytes() + info.read_bytes() + Path(__file__).read_bytes()
    ).hexdigest()[:16]
    target = directory / ("FishCompanion-" + digest)
    if target.is_file():
        return target
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        output = Path(temp) / "FishCompanion"
        subprocess.run(
            [
                "/usr/bin/xcrun",
                "clang",
                "-DFISH_STANDALONE",
                "-fobjc-arc",
                "-O2",
                "-mmacosx-version-min=12",
                "-framework",
                "AppKit",
                "-framework",
                "WebKit",
                "-framework",
                "AVFoundation",
                "-Wl,-sectcreate,__TEXT,__info_plist," + str(info),
                str(source),
                "-o",
                str(output),
            ],
            check=True,
        )
        subprocess.run(
            [
                "/usr/bin/codesign",
                "-s",
                "-",
                "--force",
                "-i",
                "local.fish.companion.desktop",
                str(output),
            ],
            check=True,
        )
        os.replace(output, target)
    return target
