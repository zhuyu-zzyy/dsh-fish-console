"""Operator-only offline recovery aid. No server, overwrite, session activation or credentials on argv."""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    os.umask(0o077)
    arg = argparse.ArgumentParser(description="仅在本机私有的空目录导出经过认证的明文副本，不连接任何数据库")
    arg.add_argument("identity", type=Path)
    arg.add_argument("backup", type=Path)
    arg.add_argument("output", type=Path)
    arg.add_argument("--origin", choices=("existing","managed"), required=True)
    opts = arg.parse_args()
    runtime = Path(sys.executable).resolve().parent
    core = runtime.parents[1] / "Core/backend"
    if not (core/"macapp/recovery.py").is_file():
        arg.error("请使用所选小肥鱼应用的内置 Python 运行")
    os.environ.update(FISH_NODE=str(runtime/"node"), FISH_MAC_NATIVE="1")
    sys.path.insert(0,str(core))
    from macapp.profile import atomic, read_private
    from macapp.recovery import verified_dump
    class Identity:
        def keys(self):
            result=read_private(opts.identity)
            if not result or len(result["backup"])<32:
                raise ValueError("本机身份缺失")
            return result
    dst=opts.output
    dst.mkdir(mode=0o700,exist_ok=False)
    with tempfile.TemporaryDirectory(dir=dst) as path:
        work=Path(path)
        info=verified_dump(Identity(),opts.backup.absolute(),work,origin=opts.origin)
        toc=subprocess.check_output([runtime/"pg_restore","--list",work/"recover.pg"],
                                    env={"PATH":"/usr/bin:/bin","LC_ALL":"C"},timeout=60)
        (dst/"restore.list").write_bytes(b"".join(line for line in toc.splitlines(keepends=True)
                                                 if b" SCHEMA - public " not in line))
        atomic(dst/"index.json",info)
        os.link(work/"recover.pg",dst/"recover.pg")
    print("经认证的本机明文副本已导出。请隔离保管，勿直接覆盖或连接旧数据库。")


if __name__=="__main__":
    main()
