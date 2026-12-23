"""Private files owned by this installation only. Never load developer .env files."""
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import stat

from app.stores.pet_window import private_directory


def atomic(path, value):
    temp = path.with_name("." + path.name + "-" + secrets.token_hex(6))
    with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
        json.dump(value, stream, ensure_ascii=False, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    temp.replace(path)


def read_private(path, default=None):
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW)) as f:
            s = os.fstat(f.fileno())
            if not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077 or s.st_size > 128 * 1024:
                raise ValueError("私有配置文件权限或大小异常")
            return json.load(f)
    except FileNotFoundError:
        return default


def locked(path):
    import fcntl
    handle = open(os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        raise
    return handle


class Profile:
    def __init__(self):
        self.root = Path(os.environ["FISH_HOME"])
        self.logs = Path(os.environ["FISH_LOGS"])
        if not self.root.is_absolute() or not self.logs.is_absolute():
            raise ValueError("数据目录无效")
        self.runtime = self.root / "runtime"
        self.config = self.root / "config"
        self.desktop = self.root / "desktop"
        self.backups = self.root / "backups"
        self.pgbin = Path(os.environ["FISH_PGBIN"])
        self.sockets = Path("/private/tmp") / ("fish-mac-%s-%s" % (os.getuid(), sha256(os.fsencode(self.root)).hexdigest()[:14]))
        self.version = os.environ["FISH_APP_VERSION"]
        for p in (self.root, self.config, self.runtime, self.desktop, self.backups, self.root / "memory",
                  self.logs, self.sockets):
            private_directory(p)
        self.options_file = self.config / "application.json"
        self.qa = os.environ.get("FISH_QA") == "1"

    def initialize(self):
        path = self.config / "local-identity.json"
        if not path.exists():
            if (self.root / "database/PG_VERSION").exists() or self.options_file.exists():
                raise ValueError("本机身份缺失，请恢复本机身份文件")
            atomic(path, {k: secrets.token_urlsafe(40) for k in ("read", "settings", "ingest", "backup")})
        self.keys()
        if not self.options_file.exists() and not (self.root / "database/PG_VERSION").exists():
            atomic(self.options_file, {"format": 1, "owner_captions": True, "database_mode": "managed"})

    def keys(self):
        values = read_private(self.config / "local-identity.json")
        if not values or any(len(values[k]) < 32 for k in ("read", "settings", "ingest", "backup")):
            raise ValueError("本机身份配置损坏")
        return values

    def options(self):
        cfg = read_private(self.options_file)
        if (not isinstance(cfg, dict) or cfg.get("format") != 1 or cfg.get("database_mode") not in {"managed","existing"}
                or any(type(cfg[k]) is not bool for k in ("setup_completed","qq_enabled","db_initialize") if k in cfg)
                or any(k in cfg for k in ("kimi_key","qq_secret","db_password"))):
            raise ValueError("未知的配置格式")
        return cfg

    def reset_connection(self):
        import stat
        path = self.options_file
        if any(self.backups.glob("before-switch-*.json")):
            raise ValueError("曾经切换过数据库，须人工核对最后使用的库名并恢复配置")
        item = path.lstat()
        if (not stat.S_ISREG(item.st_mode) or item.st_uid != os.getuid()
                or item.st_mode & 0o077 or item.st_size > 131072):
            raise ValueError("目录异常，请手动核对")
        # Only called after the user's offline recovery confirmation. Preserve exact old bytes.
        backup = self.backups / ("connection-" + secrets.token_hex(6) + ".disabled")
        os.link(path, backup, follow_symlinks=False)
        atomic(path, {"format":1, "database_mode":"managed", "offline_recovery":True, "qq_enabled":False})

    def rotate(self, name):
        out = self.logs / name
        if out.is_symlink():
            raise ValueError("日志路径无效")
        if out.exists() and out.stat().st_size >= 1024 ** 2:
            out.replace(out.with_suffix(out.suffix + ".1"))
        return out

