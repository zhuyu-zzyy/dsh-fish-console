"""Manually run the reviewed DSH job profile on macOS. The fish backend never invokes this command."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "integrations/dsh"
CLI = Path("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh")


def private_directory(directory):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    meta = directory.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
        raise ValueError("Choose an owner-only executor directory")


def initialize_pair(directory):
    pair = directory / "pair.key"
    permission = directory / "host-permission"
    if not pair.exists():
        if permission.exists() or (directory / "checks").exists():
            raise ValueError("Missing key for an existing executor")
        with pair.open("x") as key:
            key.write(secrets.token_hex(32) + "\n")
        with permission.open("x") as file:
            file.write("allow\n")


def build_profile(native_home):
    profile = native_home / "host/profiles/fish-executor"
    target = profile / "node_modules/fish-reviewed-executor"
    target.mkdir(mode=0o700, parents=True)
    for file in ("package.json", "plugin.mjs"):
        shutil.copyfile(PLUGIN / file, target / file)
    manifest = {
        "name": "fish-executor-profile",
        "version": "1.0.0",
        "private": True,
        "dsh": {"profile": {"bundles": []}},
    }
    patch = [
        {
            "insert": [
                {"id": "jobs", "name": "@deepseek-ai/dsh-jobs-local"},
                {"id": "self-check", "name": "fish-reviewed-executor"},
            ]
        }
    ]
    for name, payload in (("package.json", manifest), ("cordis.patch.yml", patch)):
        (profile / name).write_text(json.dumps(payload, indent=2) + "\n")
    return profile


def sandbox_policy(directory, native_home):
    def quoted(p):
        return json.dumps(str(p), ensure_ascii=False)

    roots = [directory.resolve(), native_home.resolve()]
    paths = " ".join("(subpath " + quoted(p) + ")" for p in roots)
    ancestors = {a for p in roots for a in p.parents}
    metadata = " ".join("(literal " + quoted(p) + ")" for p in ancestors)
    return f"""(version 1)(allow default)(deny network*)(allow network* {paths})
(allow network-inbound (local unix-socket))(deny file-read* (subpath {quoted(Path.home().resolve())}))
(allow file-read-metadata {metadata})(allow file-read* {paths})
(deny file-write*)(allow file-write* {paths} (literal "/dev/null") (literal "/dev/tty"))"""


def run_host(directory, native_home, lock_fd, log):
    profile = build_profile(native_home)
    env = {
        "PATH": os.defpath,
        "HOME": str(native_home),
        "DSH_HOME": str(native_home / "host"),
        "FISH_DSH_DIRECTORY": str(directory),
        "TMPDIR": str(native_home),
        "LANG": "en_US.UTF-8",
        "LC_ALL": "C",
        "DO_NOT_TRACK": "1",
    }
    child = None
    stopping = None

    def forward(signum, frame):
        nonlocal stopping
        stopping = signum
        if child is not None:
            try:
                os.killpg(child.pid, signum)
            except ProcessLookupError:
                pass

    previous = {sig: signal.signal(sig, forward) for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
    try:
        child = subprocess.Popen(
            [
                "/usr/bin/sandbox-exec",
                "-p",
                sandbox_policy(directory, native_home),
                CLI,
                "--profile",
                "fish-executor",
            ],
            cwd=profile,
            env=env,
            start_new_session=True,
            pass_fds=(lock_fd,),
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
        )
        if stopping:
            forward(stopping, None)
        result = child.wait()
        return 0 if stopping else result
    finally:
        if child is not None and child.poll() is None:
            forward(signal.SIGTERM, None)
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                forward(signal.SIGKILL, None)
                child.wait()
        for sig, handler in previous.items():
            signal.signal(sig, handler)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, default=ROOT / ".runtime/dsh-executor")
    parser.add_argument(
        "--permission",
        choices=("allow", "revoke"),
        help="Change the DSH-side grant for an existing pairing and exit",
    )
    args = parser.parse_args()
    os.umask(0o077)
    directory = args.directory.absolute()
    if args.permission:
        if not directory.is_dir():
            raise ValueError("Executor has not been paired")
        private_directory(directory)
        pair = directory / "pair.key"
        if not pair.is_file() or pair.is_symlink():
            raise ValueError("Executor has not been paired")
        with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as file:
            file.write(args.permission + "\n")
        os.replace(file.name, directory / "host-permission")
        return 0
    if not CLI.is_file():
        sys.exit("Installed DeepSeek Harness CLI unavailable")
    private_directory(directory)
    with os.fdopen(
        os.open(directory / "host.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "a"
    ) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        initialize_pair(directory)
        path = directory / "executor.sock"
        if path.exists():
            if not stat.S_ISSOCK(path.lstat().st_mode):
                raise ValueError("Unexpected socket path")
            with socket.socket(socket.AF_UNIX) as probe:
                try:
                    probe.connect(str(path))
                except ConnectionRefusedError:
                    path.unlink()
                else:
                    raise ValueError("Executor already running")
        # DSH's native host needs a separate short profile path. Pairing and the no-replay ledger survive it.
        log_path = directory / "executor.log"
        with (
            tempfile.TemporaryDirectory(prefix="fish-dsh-", dir="/private/tmp") as scratch,
            os.fdopen(
                os.open(log_path, os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW, 0o600), "ab"
            ) as log,
        ):
            meta = os.fstat(log.fileno())
            if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
                raise ValueError("Executor log must be private")
            print(f"正在启动专用 DSH，按 Ctrl+C 可停止。运行日志 {log_path}", flush=True)
            return run_host(directory, Path(scratch), lock.fileno(), log)


if __name__ == "__main__":
    sys.exit(main())
