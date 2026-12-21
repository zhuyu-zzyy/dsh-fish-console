"""Audit a signed install against a build and its enumerated source. Do not print suspected secrets."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import plistlib
import tomllib
import re
import subprocess
import unicodedata


def main():
    p=argparse.ArgumentParser()
    p.add_argument("app",type=Path)
    p.add_argument("build",type=Path)
    p.add_argument("report",type=Path)
    args=p.parse_args()
    if args.report.exists():
        raise ValueError("请选择新的报告文件")
    app=args.app.resolve()
    subprocess.run(["/usr/bin/codesign","--verify","--deep","--strict",app],check=True)
    meta=json.loads((args.build/"build.json").read_text())
    def catalog(label,field):
        raw=(args.build/label).read_bytes()
        if sha256(raw).hexdigest()!=meta[field]:
            raise ValueError("清单已变化")
        return raw
    expected={s[66:]:s[:64] for s in catalog("app.sha256","manifest").decode().splitlines()}
    source=json.loads(catalog("source.json","source"))
    # Reviewed vendor strings, tied to exact bytes. Report them separately, never drop new hits.
    reviewed={
        ("Contents/Resources/Runtime/bin/node","credential"):"38165397c9ca36675949cb775bb638006e420e28cd5a2455cb30a930bc5e2c28",
        ("Contents/Resources/Runtime/bin/node","private_key"):"38165397c9ca36675949cb775bb638006e420e28cd5a2455cb30a930bc5e2c28",
        ("Contents/Resources/Runtime/lib/python3.13/site-packages/httpx/_urls.py","url_credential"):"a9ef05964015f9499a66e55cd0c4e1e0ae7a51f93cd9a1fe9e007d793edb7981",
        ("Contents/Resources/Runtime/lib/python3.13/site-packages/pydantic/networks.py","url_credential"):"6085ec09a594a84ec533000ee6e8d85c294c2f123728fe9ed8c755c273f95f8b",
        ("Contents/Resources/Runtime/lib/python3.13/site-packages/sqlalchemy/dialects/postgresql/psycopg.py","url_credential"):"12ee64e58213fc58369c06097f44bd4e89fd9e6fd9bc4a517bed97c6421b38bd"
    }
    examples=[]
    issues=[]
    found={}
    core=app/"Contents/Resources/Core"
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    project = tomllib.loads((core / "backend/pyproject.toml").read_text())
    locked = tomllib.loads((core / "backend/uv.lock").read_text())["package"]
    versions = [p["version"] for p in locked if p["name"] == project["project"]["name"]]
    if not (info["FishRelease"] == info["CFBundleShortVersionString"] == meta["version"]
            == project["project"]["version"] == json.loads((core / "package.json").read_text())["version"]
            and versions == [meta["version"]]
            and info["CFBundleVersion"] == meta["build_number"] == str(project["tool"]["fish"]["macos"]["build-number"])):
        issues.append(("app","version_mismatch"))
    rules={
        "credential": rb'(?i)\b(?:sk-[a-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|ghp_[a-zA-Z0-9]{32,}|xox[baprs]-[0-9]+-[A-Za-z0-9-]{16,})',
        "private_key":rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----',
        "url_credential":rb'(?:postgres(?:ql)?(?:\+psycopg)?|https?)://[^/\s:@]{1,128}:[^\s/@]{8,128}@',
        "secret_literal":rb'''(?i)\b(?:api_key|kimi_key|qq_secret|qq_app_secret|clientSecret|ingest_token|db_password|access_token|admin_token|settings_token)["']?\s*[:=]\s*["'][a-zA-Z0-9_\-\.]{16,}["']''',
        "private_home":re.escape(str(Path.home()).encode() + b"/"),
    }
    types=Counter()
    matched=0
    for f in sorted(app.rglob("*")):
        key=unicodedata.normalize("NFC",f.relative_to(app).as_posix())
        if f.is_symlink():raise ValueError("不允许链接")
        if f.is_dir():continue
        data=f.read_bytes()
        h=sha256(data).hexdigest()
        if key in found or h!=expected.get(key): issues.append((key,"manifest"))
        found[key]=h
        if (any(x in {".git",".runtime",".venv",".DS_Store","__pycache__","node_modules","backups","local-identity.json",
                       "application.json","PG_VERSION","pgpass","portrait.png"} or x.startswith(".env") for x in f.relative_to(app).parts)
            or f.suffix.lower() in {".log",".backup",".fishdb",".fishmemory",".psd",".cmo3",".clip",".psb",".sqlite",".sqlite3",
                                     ".dump",".db",".command",".p12",".key",".p8",".mobileprovision",".pyc",".zip",".dmg",".swp"}):
            issues.append((key,"private_file"))
        if f.is_relative_to(core):
            name=f.relative_to(core).as_posix()
            if name=="package.json":
                if set(json.loads(data))!={"name","private","type","version"}:issues.append((key,"package"))
            elif source.get(name)!=h:
                issues.append((key,"source_mismatch"))
            else:
                matched+=1
            types[f.suffix]+=1
        for kind,rule in rules.items():
            if re.search(rule,data):
                if reviewed.get((key,kind))==h:
                    examples.append((key,kind,h))
                else:
                    issues.append((key,kind))
    if found!=expected or len(found)!=meta["files"]:
        issues.append(("app","inventory"))
    report={"version":meta["version"],"app_manifest":meta["manifest"],"source_manifest":meta["source"],
            "files":len(found),"core_files_matching_source":matched,"core_types":dict(types),
            "reviewed_vendor_matches":examples,"rules":list(rules),"signature":"verified ad-hoc","issues":issues,
            "limitations":"静态规则、逐项清单及源码对照。无法证明任意编码的私密内容不存在，也不等同于公证。"}
    args.report.write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print("files",len(found),"issues",len(issues))
    if issues:raise SystemExit(1)


if __name__=="__main__":
    main()
