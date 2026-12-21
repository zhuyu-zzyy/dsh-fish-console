"""Build the existing AppKit window for the independent host."""

from hashlib import sha256
import os
import plistlib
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
        metadata = plistlib.loads(info.read_bytes())
        if directory.name == 'rc1':
            metadata.update(CFBundleIdentifier='local.fish.companion.rc1', CFBundleName='小肥鱼 RC1 验收桌宠')
        elif directory.name == 'rc1-preview':
            metadata.update(CFBundleIdentifier='local.fish.companion.rc1.preview', CFBundleName='小肥鱼 RC1 表情预览')
        elif directory.name == 'companion4':
            metadata.update(CFBundleIdentifier='local.fish.companion.routingdev', CFBundleName='小肥鱼渠道开发桌宠')
        elif directory.name == 'companion3':
            metadata.update(CFBundleIdentifier='local.fish.companion.topicdev', CFBundleName='小肥鱼话题开发桌宠')
        elif directory.name == 'companion2':
            metadata.update(CFBundleIdentifier='local.fish.companion.chatdev', CFBundleName='小肥鱼对话开发桌宠')
        elif directory.name != 'desktop':
            metadata.update(CFBundleIdentifier='local.fish.companion.emotionlife', CFBundleName='小肥鱼模拟桌宠')
        info = Path(temp) / 'Info.plist'
        info.write_bytes(plistlib.dumps(metadata))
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
                metadata['CFBundleIdentifier'],
                str(output),
            ],
            check=True,
        )
        os.replace(output, target)
    return target
