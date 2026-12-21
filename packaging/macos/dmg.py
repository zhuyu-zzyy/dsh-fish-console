#!/usr/bin/env python3
"""Create and verify an offline macOS DMG, then reproduce a Finder copy in a private directory."""
from argparse import ArgumentParser
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import tempfile
import time
import unicodedata

ACCEPTANCE = Path(__file__).resolve().parents[3] / "dev/macos-acceptance"
HDI = "/usr/bin/hdiutil"
APP = "小肥鱼.app"
BINARIES = ("MacOS/FishCompanion", "Helpers/FishPet", "Resources/Runtime/bin/python3",
            "Resources/Runtime/bin/node", "Resources/Runtime/bin/postgres")


def require(test, message):
    if not test:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        sha = sha256()
        for data in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(data)
        return sha.hexdigest()


def run(*args):
    result = subprocess.run(args, env={"PATH":"/usr/bin:/bin:/usr/sbin:/sbin", "LC_ALL":"en_US.UTF-8"},
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise RuntimeError(" ".join(str(arg) for arg in args) + "\n" +
                           result.stderr.decode(errors="replace")[-2048:])
    return result.stdout


def inventory(app):
    """The HFS+ image may use decomposed Unicode, but no path aliases are allowed."""
    files = {}
    for f in sorted(app.rglob("*")):
        require(not f.is_symlink(), f"链接不能位于应用内 {f.name}")
        if f.is_file():
            name = unicodedata.normalize("NFC", f.relative_to(app).as_posix())
            require(name not in files, f"重复路径 {name}")
            files[name] = digest(f)
        else:
            require(f.is_dir(), "应用内存在非常规文件")
    return files


def check_app(app, reference, version):
    require(app.name == APP and app.is_dir() and not app.is_symlink(), "缺少小肥鱼.app")
    files = inventory(app)
    mismatch = [path for path in set(files) | set(reference) if files.get(path) != reference.get(path)]
    require(not mismatch, f"文件摘要不同或缺失 {sorted(mismatch)[:5]}")
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", app)
    info = plistlib.loads((app/"Contents/Info.plist").read_bytes())
    require(info["FishRelease"] == info["CFBundleShortVersionString"] == version and info["CFBundleExecutable"] == "FishCompanion", "版本不匹配")
    require((app/"Contents/Resources"/info["CFBundleIconFile"]).is_file(), "缺少图标")
    for rel in BINARIES:
        binary = app / "Contents" / rel
        require(os.access(binary, os.X_OK), f"没有执行权限 {rel}")
        require(run("/usr/bin/lipo", "-archs", binary).split() == [b"arm64"], f"非 arm64 {rel}")
    return {"files":len(files), "content_equal":True, "codesign_strict":True,
            "executable_paths":list(BINARIES), "arm64":True, "version":version,
            "bundle":info["CFBundleIdentifier"], "build":info["CFBundleVersion"]}


def identity(image, mount):
    """Only identify our exact image + unique user-owned mount. Never use a global disk index."""
    records = plistlib.loads(run(HDI, "info", "-plist")).get("images", [])
    targets = []
    for row in records:
        source = row.get("image-path")
        if not source or unicodedata.normalize("NFC", source) != unicodedata.normalize("NFC", str(image)):
            continue
        for entity in row.get("system-entities", []):
            path = entity.get("mount-point")
            if path and unicodedata.normalize("NFC", path) == unicodedata.normalize("NFC", str(mount)):
                targets.append(entity.get("dev-entry"))
    require(len(targets) <= 1, "挂载记录不唯一")
    return targets[0] if targets else None


@contextmanager
def mounted(image, out):
    # No auto-open, writeable mount or forced detach, even if a verification fails.
    mount = Path(tempfile.mkdtemp(prefix="mount-", dir=out))
    owned = None
    try:
        attached = plistlib.loads(run(HDI, "attach", "-readonly", "-nobrowse", "-noautoopen",
                                      "-mountpoint", mount, "-plist", image))
        devices = [entry["dev-entry"] for entry in attached["system-entities"] if "mount-point" in entry]
        require(len(devices) == 1 and re.fullmatch(r"/dev/disk[0-9]+(s[0-9]+)*", devices[0]),
                "要求单一只读挂载")
        owned = devices[0]
        require(owned == identity(image, mount), "挂载设备来源不符")
        require(os.path.ismount(mount) and os.statvfs(mount).f_flag & os.ST_RDONLY, "非只读卷")
        yield mount
    finally:
        if os.path.ismount(mount):
            current = identity(image, mount)
            require(current is not None and (owned is None or owned == current), "挂载身份已改变，未尝试卸载")
            run(HDI, "detach", mount)
        require(not os.path.ismount(mount) and identity(image, mount) is None, "未能确认临时卷已卸载")
        if mount.exists():
            mount.rmdir()


def create(app, out, installation):
    require(app.name == APP and not app.is_symlink(), "请选择 build.py 的独立输出应用")
    app, out = app.resolve(strict=True), out.resolve()
    require(out.is_relative_to(ACCEPTANCE.resolve()) and not out.is_relative_to(app),
            "验收产物必须在 macos-acceptance 下的全新目录")
    require(not out.exists() and not installation.is_absolute() and installation.parts
            and ".." not in installation.parts, "验收目录必须全新，安装子目录须为相对路径")
    build = json.loads((app.parent/"build.json").read_text())
    version = build["version"]
    workspace_version = json.loads((Path(__file__).resolve().parents[2] / "package.json").read_text())["version"]
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) and version == workspace_version,
            "安装包版本必须与当前工作区一致")
    require(build["architecture"] == "arm64" and build["signature"] == "ad-hoc", "要求本机 ad-hoc 验收构建")
    listing = app.parent/"app.sha256"
    require(build["manifest"] == digest(listing), "输入清单不一致")
    expected = {line[66:]:line[:64] for line in listing.read_text().splitlines() if line}
    require(build["files"] == len(expected), "文件数不一致")
    started = time.monotonic()
    result = {"version":version, "platform":"macOS-arm64", "app_manifest":build["manifest"],
              "signature":"ad-hoc", "developer_identity_used":False, "notarized":False,
              "installation":"isolated ditto copy", "launched_by_this_script":False}
    result["source"] = check_app(app, expected, version)
    out.mkdir(parents=True, mode=0o700)
    print("building", out, flush=True)
    image = out / f"小肥鱼-{version}-macOS-arm64.dmg"
    shutil.copyfile(listing, out/"app.sha256")
    with tempfile.TemporaryDirectory(prefix="stage-",dir=out) as stage:
        staging = Path(stage)
        run("/usr/bin/ditto", app, staging/APP)
        (staging/"Applications").symlink_to("/Applications")
        check_app(staging/APP, expected, version)
        run(HDI, "create", "-srcfolder", staging, "-volname", f"小肥鱼 {version}",
            "-fs", "HFS+", "-format", "UDZO", "-nospotlight", "-srcowners", "off", image)
    run(HDI, "verify", image)
    result.update(dmg=str(image), bytes=image.stat().st_size, sha256=digest(image), hdiutil_verify=True)
    (out / (image.name + ".sha256")).write_text(f"{result['sha256']}  {image.name}\n")
    target = out/installation
    target.mkdir(mode=0o700, parents=True)
    with mounted(image, out) as volume:
        link = volume / "Applications"
        require(link.is_symlink() and os.readlink(link)=="/Applications", "Applications 链接错误")
        visible = sorted(f.name for f in volume.iterdir() if not f.name.startswith("."))
        require(visible == ["Applications", APP], "镜像内包含多余内容")
        result.update(mounted_readonly=True, finder_items=visible, applications_link=os.readlink(link))
        result["mounted"] = check_app(volume/APP, expected, version)
        run("/usr/bin/ditto", volume/APP, target/APP)
    result.update(detached=True, installed_app=str(target/APP))
    result["installed"] = check_app(target/APP, expected, version)
    require(result["source"]==result["mounted"]==result["installed"], "安装前后不一致")
    require(digest(image)==result["sha256"], "镜像发生改变")
    result["elapsed_seconds"] = round(time.monotonic()-started, 2)
    (out/"dmg.json").write_text(json.dumps(result, ensure_ascii=False, indent=2)+"\n")
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)


if __name__=="__main__":
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, required=True, help="Fresh output of build.py")
    parser.add_argument("--out", type=Path, required=True, help="A new folder under macos-acceptance")
    parser.add_argument("--installation", type=Path, default=Path("模拟安装/中文 路径/Applications"),
                        help="Test install directory relative to --out")
    arguments = parser.parse_args()
    os.umask(0o077)
    create(arguments.app, arguments.out, arguments.installation)
