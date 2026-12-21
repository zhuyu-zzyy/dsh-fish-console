#!/usr/bin/env python3
"""Build into a fresh directory. No credentials, venv or development launchers in the app."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import time
import tomllib

SRC = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(SRC / "backend"))
from scripts.release_source import app_files, source_files

ACCEPTANCE = SRC.parent / "dev/macos-acceptance"
SWIFT = SRC / "apps/macos/Sources"
AVATAR = SRC / "lib/avatar"
BUNDLE = "local.fish.companion.macos"
TARGET = "arm64-apple-macosx13.5"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def run(*args, **kwargs):
    print("·", Path(args[0]).name, *[str(a) for a in args[1:3]], flush=True)
    subprocess.run([str(a) for a in args], check=True, **kwargs)


def manifest(folder):
    if any(p.is_symlink() for p in folder.rglob("*")):
        raise ValueError("禁止将符号链接带入应用")
    return {str(f.relative_to(folder)):sha(f) for f in sorted(folder.rglob("*")) if f.is_file()}


def check_version(version):
    """Refuse to relabel an unrelated checkout or ship stale package metadata."""
    project = tomllib.loads((SRC / "backend/pyproject.toml").read_text())
    lock = tomllib.loads((SRC / "backend/uv.lock").read_text())
    locked = [p["version"] for p in lock["package"] if p["name"] == project["project"]["name"]]
    node = json.loads((SRC / "package.json").read_text())["version"]
    if not (re.fullmatch(r"(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}", version)
            and version == project["project"]["version"] == node and locked == [version]):
        raise ValueError("请使用与 pyproject.toml、uv.lock 和 package.json 一致的发布版本")
    number = project["tool"]["fish"]["macos"]["build-number"]
    if type(number) is not int or number <= 0:
        raise ValueError("macOS 构建号必须为正整数")
    return str(number)


def build(version, out, runtime, *, development=False):
    if out.is_relative_to(SRC) or runtime.is_relative_to(SRC):
        raise ValueError("构建产物和运行包必须位于工作区外")
    start = time.monotonic()
    build_number = check_version(version)
    if not (runtime/"bin/python3").is_file():
        raise ValueError("请先构建独立 Runtime")
    out.mkdir(mode=0o700,parents=True,exist_ok=True)
    package = out/"小肥鱼.app"
    if package.exists():
        raise FileExistsError("请指定新的构建目录，旧产物不会被覆盖")
    identifier = BUNDLE + (".workspace.dev" if development else ".rc")
    c = package/"Contents"
    r = c/"Resources"
    for path in (c/"MacOS", c/"Helpers", r/"Core"):
        path.mkdir(parents=True)
    info = dict(CFBundleIdentifier=identifier,CFBundleName="小肥鱼",CFBundleDisplayName="小肥鱼",
                CFBundleVersion=build_number,
                CFBundleShortVersionString=version,FishRelease=version,CFBundleDevelopmentRegion="zh_CN",
                CFBundleExecutable="FishCompanion",CFBundleInfoDictionaryVersion="6.0",
                CFBundleIconFile="Fish.icns",CFBundlePackageType="APPL",LSUIElement=True,
                NSHighResolutionCapable=True,LSMinimumSystemVersion="13.5",
                NSAppTransportSecurity=dict(NSAllowsLocalNetworking=True),
                NSHumanReadableCopyright="小肥鱼 · 本机候选验收")
    (c/"Info.plist").write_bytes(plistlib.dumps(info))
    helper = dict(CFBundleIdentifier=identifier+".pet",CFBundleName="小肥鱼桌宠",LSUIElement=True,
                  CFBundleVersion=build_number,CFBundleShortVersionString=version,NSHighResolutionCapable=True)
    helper_info = out/"Helper.plist"
    helper_info.write_bytes(plistlib.dumps(helper))
    cache = out.parent.parent/"compile-cache"
    cache.mkdir(exist_ok=True)
    flags = ["-module-cache-path", cache, "-target", TARGET, "-O", "-swift-version","5"]
    run("/usr/bin/xcrun","swiftc",*flags,*sorted(SWIFT.glob("*.swift")),"-o",c/"MacOS/FishCompanion")
    run("/usr/bin/xcrun","clang","-target",TARGET,"-DFISH_STANDALONE","-fobjc-arc","-O2",
        "-framework","AppKit","-framework","WebKit","-framework","AVFoundation",
        "-Wl,-sectcreate,__TEXT,__info_plist,"+str(helper_info), AVATAR/"desktop/FishPet.m","-o",c/"Helpers/FishPet")
    icons = out/"Fish.iconset"
    icons.mkdir(exist_ok=True)
    run("/usr/bin/xcrun","swiftc",*flags,SRC/"packaging/macos/Icon.swift","-o",out/"icon-builder")
    run(out/"icon-builder",AVATAR/"desktop/right-peek.png",icons)
    # Pack Apple's standard PNG icon records directly. This also works in a headless build.
    import struct
    sections = []
    for tag, pt, retina in (("icp4",16,False),("ic11",16,True),("icp5",32,False),("ic12",32,True),
                             ("ic07",128,False),("ic13",128,True),("ic08",256,False),("ic14",256,True),
                             ("ic09",512,False),("ic10",512,True)):
        data = (icons/(f"icon_{pt}x{pt}"+("@2x" if retina else "")+".png")).read_bytes()
        sections.append(tag.encode()+struct.pack(">I",8+len(data))+data)
    contents = b"".join(sections)
    (r/"Fish.icns").write_bytes(b"icns"+struct.pack(">I",8+len(contents))+contents)
    for src in app_files():
        if src.resolve() != src or not src.is_file():
            raise ValueError(src)
        dst=r/"Core"/src.relative_to(SRC)
        dst.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(src,dst)
    (r/"Core/package.json").write_text(json.dumps({"name":"fish-companion","private":True,"type":"module","version":version}))
    (r/"NOTICE.txt").write_text("小肥鱼 "+version+"\n仅供本机开发验收。角色、动作与纹理并未获准公开再分发。\n"
        "渲染许可见 Core/lib/avatar/PURISM-LICENSE.txt。第三方依赖许可见 Runtime/licenses。\n")
    listed = {line[66:].lstrip("*"):line[:64] for line in (runtime/"SHA256SUMS").read_text().splitlines() if line}
    material = manifest(runtime)
    material.pop("SHA256SUMS")
    if material != listed:
        raise ValueError("运行包校验失败 " + str(list(set(listed)^set(material))[:3]))
    inventory=json.loads((runtime/"licenses/runtime.json").read_text())
    if inventory["uv_lock_sha256"] != sha(SRC/"backend/uv.lock"):
        raise ValueError("运行包与本次依赖锁不一致")
    shutil.copytree(runtime, r/"Runtime")
    run("/usr/bin/codesign","--force","--sign","-","--identifier",identifier+".pet",c/"Helpers/FishPet")
    run("/usr/bin/codesign","--force","--sign","-",package)
    run("/usr/bin/codesign","--verify","--strict","--deep",package)
    result = manifest(package)
    (out/"app.sha256").write_text("".join(f"{h}  {path}\n" for path,h in result.items()))
    files = {}
    for p in sorted(source_files()):
        if p.resolve() != p or not p.is_file():
            raise ValueError(p)
        files[str(p.relative_to(SRC))] = sha(p)
    (out/"source.json").write_text(json.dumps(files,indent=2,ensure_ascii=False))
    frozen = ACCEPTANCE/"1.3.0a0/source-inventory.json"
    if frozen.is_file():
        initial=json.loads(frozen.read_text())["included"]
        (out/"changes.json").write_text(json.dumps({k: ("added" if k not in initial else "missing" if k not in files else "changed")
            for k in sorted(set(files)|set(initial)) if files.get(k)!=initial.get(k)},ensure_ascii=False,indent=2))
    meta={"version":version,"build_number":build_number,"identifier":identifier,"app":str(package),"files":len(result),"manifest":sha(out/"app.sha256"),
          "schema":"0015_companion_cognition","source":sha(out/"source.json"),
          "architecture":"arm64","signature":"ad-hoc","runtime":sha(runtime/"SHA256SUMS"),
          "duration":round(time.monotonic()-start,3)}
    (out/"build.json").write_text(json.dumps(meta,indent=2,ensure_ascii=False))
    print(meta)


if __name__ == "__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("version")
    parser.add_argument("output",type=Path)
    parser.add_argument("--runtime", type=Path)
    parser.add_argument("--development", action="store_true", help="Use the isolated source-workspace profile")
    opts=parser.parse_args()
    runtime = opts.runtime or ACCEPTANCE / "main-dev" / opts.version / "Runtime"
    build(opts.version, opts.output.resolve(), runtime.resolve(), development=opts.development)

