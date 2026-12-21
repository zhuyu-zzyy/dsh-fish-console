"""Database lifetime for the App. Never migrate an existing database during startup."""
import os
from pathlib import Path
import re
import sys
import stat
import subprocess
import time
from hashlib import sha256

from .profile import atomic, read_private

MANAGED = "fish_mac"
PORT = 26831
USER = "fish_companion"


def external_options(cfg):
    name, user = cfg.get("db_name", ""), cfg.get("db_user", "")
    sock, port = Path(cfg.get("db_socket", "")), cfg.get("db_port", 0)
    if not (re.fullmatch("fish_mac_[a-z0-9_]{1,42}", name) and re.fullmatch("[a-zA-Z_][a-zA-Z_0-9]{0,61}", user)
            and sock.is_absolute() and sock.is_dir() and not sock.is_symlink()
            and sock.stat().st_uid == os.getuid() and not sock.stat().st_mode & 0o077
            and type(port) is int and 1024 < port <= 65535 and port not in {18764, 18801, 26801, 26411, 26831}
            and not any(part in str(sock.resolve()) for part in ("dsh-fish", "fish-chat-", "fish-model-", "fish-emotion-"))
            and not any(c in str(sock) for c in ",\n\r")):
        raise ValueError("需要独立本机库 fish_mac_*、有效用户、自有 Unix 套接字目录及独立端口")
    return dict(host=str(sock.resolve()), port=port, user=user, dbname=name, connect_timeout=4)


def connection(profile, cfg, secrets):
    options = {"host": str(profile.sockets), "port": PORT, "user": USER,
               "dbname": cfg.get("managed_db", MANAGED), "connect_timeout": 4}
    if cfg.get("database_mode") == "existing":
        options = external_options(cfg)
        if profile.qa and Path(options["host"]) != profile.sockets.resolve():
            raise ValueError("验收模式仅允许本次实验的指定套接字")
        if secrets.get("db_password"):
            options["password"] = secrets["db_password"]
    elif not re.fullmatch(r"fish_mac(?:_restore_[a-f0-9]{12})?", options["dbname"]):
        raise ValueError("本机库标识无效")
    return options


def sqlalchemy_url(opts):
    from sqlalchemy import URL
    return URL.create("postgresql+psycopg", username=opts["user"], password=opts.get("password"),
                      database=opts["dbname"], query={"host": opts["host"], "port": str(opts["port"]),
                      "connect_timeout": "4"}).render_as_string(hide_password=False)


def migrate(conn, target="head"):
    from alembic import command
    from alembic.config import Config
    from app.core.config import ROOT
    config = Config(str(ROOT / "alembic.ini"))
    config.attributes["connection"] = conn
    command.upgrade(config, target)


def check_external(p, cfg, vault, allow_empty=False):
    """Only inspect a user-selected, private, macOS application database."""
    import psycopg
    from app.core.version import SCHEMA_REVISION
    if cfg.get("database_mode") != "existing":
        raise ValueError("需要已指定的独立外部库")
    opts = connection(p, cfg, vault)
    path = Path(opts["host"]) / (".s.PGSQL." + str(opts["port"]))
    if not stat.S_ISSOCK(path.lstat().st_mode) or path.stat().st_uid != os.getuid():
        raise ValueError("未找到属于当前用户的本机数据库")
    with psycopg.connect(**opts) as db:
        db.read_only = True
        db.execute("SET LOCAL statement_timeout='4s'")
        target = db.execute("SELECT current_database(),current_user,current_setting('port')").fetchone()
        if target != (opts["dbname"], opts["user"], str(opts["port"])):
            raise ValueError("连接目标与所选数据库不符")
        if not db.execute("select to_regclass('public.alembic_version')").fetchone()[0]:
            if allow_empty and not p.qa and not db.execute("""select 1 from pg_class c join pg_namespace n
               on n.oid=c.relnamespace where n.nspname='public' limit 1""").fetchone():
                return "empty"
            raise ValueError("外部库未初始化")
        rows = db.execute("select version_num from public.alembic_version").fetchall()
        if rows != [(SCHEMA_REVISION,)]:
            raise ValueError("外部库结构不兼容，请先离线迁移")
        return SCHEMA_REVISION


def verify_database(p, db):
    directory, marker = db.execute("select current_setting('data_directory'), current_setting('fish.instance',true)").fetchone()
    if (Path(directory).resolve() != (p.root / "database").resolve()
            or marker != sha256(p.keys()["backup"].encode()).hexdigest()[:24]):
        raise RuntimeError("拒绝接管其他数据库实例")


def provision(p, cfg, raw):
    import psycopg
    from .preferences import bound_vault
    vault = bound_vault(cfg, raw)
    opts = connection(p, cfg, vault)
    external = cfg["database_mode"] == "existing"
    if external:
        check_external(p, cfg, vault, cfg.get("db_initialize") is True)
    lease = psycopg.connect(**opts, autocommit=True)
    try:
        if not external:
            verify_database(p, lease)
        if not lease.execute("select pg_try_advisory_lock(hashtext('fish.mac.service'))").fetchone()[0]:
            raise RuntimeError("当前库已由其他应用使用")
        url = sqlalchemy_url(opts)
        install_schema(url, allow_empty=not external or (cfg.get("db_initialize") is True and not p.qa))
        if external and cfg.get("db_initialize"):
            if p.options() != cfg:
                raise ValueError("配置在初始化期间发生变化")
            cfg.pop("db_initialize")
            atomic(p.options_file, cfg)
        p.service_lease = lease
        return url
    except BaseException:
        lease.close()
        raise


def install_schema(url, *, allow_empty):
    from app.core.db import connect
    from app.core.version import SCHEMA_REVISION
    from sqlalchemy import text
    from app.schemas.desktop import PetEdit, PetOptions
    from app.schemas.identity import HomeEdit
    from app.service.agent_settings import AgentSettings
    from app.service.desktop import Desktop
    from app.stores.pet_window import PetWindow
    engine, sessions = connect(url)
    try:
        with engine.begin() as c:
            c.execute(text("SELECT pg_advisory_xact_lock(hashtext('fish.install'))"))
            if c.scalar(text("select to_regclass('public.alembic_version')")):
                if c.scalar(text("select version_num from public.alembic_version")) != SCHEMA_REVISION:
                    raise RuntimeError("数据库版本不匹配，请在备份后执行独立升级")
                return False
            if not allow_empty or c.scalar(text("select count(*) from pg_class c join pg_namespace n on "
                                                "n.oid=c.relnamespace where n.nspname='public'")):
                raise RuntimeError("仅允许初始化已确认的独立空库")
            migrate(c)
            # Use the existing application services on the provisioning transaction.
            sessions.configure(bind=c)
            agent = AgentSettings(sessions, "")
            state = agent.state()
            if not state["home"]["enabled"]:
                agent.update("home", HomeEdit(revision=state["agent"]["revision"], name="陪伴工作区", enabled=True))
            desk = Desktop(sessions, "", PetWindow(os.environ["FISH_MAC_DESKTOP"]))
            state = desk.state()
            desk.save(PetEdit(revision=state["revision"], options=PetOptions(
                **(state["options"] | {"source": "home", "voice": False, "scale": 50, "auto_open": True}))))
            return True
    finally:
        engine.dispose()


class Postmaster:
    """Keep an unshared writer to the guard. Never signal an imported PID."""
    def __init__(self, args, env, log):
        self.guard = subprocess.Popen(
            [sys.executable, "-IB", Path(__file__).with_name("pg_guard.py"), *args],
            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, start_new_session=True)
        try:
            self.pid = int(self.guard.stdout.readline(32))
        except Exception:
            self.stop()
            raise
        finally:
            self.guard.stdout.close()

    def poll(self):
        return self.guard.poll()

    def stop(self):
        self.guard.stdin.close()
        self.guard.wait(timeout=40)


class Cluster:
    def __init__(self, profile, opts):
        self.p = profile
        self.proc = None
        self.data = profile.root / "database"
        self.options = opts
        self.owned = False
        self.environment = {"LC_ALL": "C", "LANG": "C", "PATH": "/usr/bin:/bin", "HOME": str(profile.root),
                            "PGHOST": str(profile.sockets), "PGPORT": str(PORT), "PGUSER": USER}
        self.identity = sha256(profile.keys()["backup"].encode()).hexdigest()[:24]

    def tool(self, name, *args):
        with self.p.rotate("postgres.log").open("ab") as log:
            subprocess.run([self.p.pgbin / name, *args], env=self.environment, stdout=log, stderr=log,
                           stdin=subprocess.DEVNULL, timeout=90, check=True)

    def start(self):
        import psycopg
        cfg = self.p.options()
        if cfg["database_mode"] == "existing":
            if self.options != connection(self.p, cfg, {"db_password":self.options.get("password")}):
                raise ValueError("本机库与所选数据库不一致")
            return
        if self.options != connection(self.p, cfg, {}):
            raise ValueError("启动配置已更改")
        if self.data.is_symlink():
            raise RuntimeError("不允许链接数据库目录")
        if not (self.data / "PG_VERSION").exists():
            if self.data.exists() and any(self.data.iterdir()):
                raise RuntimeError("数据库初始化未完成，已保留原目录")
            self.tool("initdb", "-D", self.data, "-U", USER, "--encoding=UTF8", "--locale=C",
                      "--auth-local=trust", "--auth-host=reject")
            atomic(self.data / "fish-owner.json", {"instance": self.identity})
        if (self.data / "PG_VERSION").read_text().strip() != "18" or read_private(
                self.data / "fish-owner.json") != {"instance": self.identity}:
            raise RuntimeError("数据库目录或版本不属于此应用")
        source = self.options | {"dbname": "postgres", "connect_timeout": 2}
        try:
            db = psycopg.connect(**source)
        except psycopg.OperationalError:
            db = None
        if db is None:
            with self.p.rotate("postgres.log").open("ab") as log:
                self.proc = Postmaster(
                    [self.p.pgbin / "postgres", "-D", self.data, "-k", str(self.p.sockets),
                     "-p", str(PORT), "-c", "listen_addresses=", "-c", "unix_socket_permissions=0700",
                     "-c", "max_connections=42", "-c", "shared_buffers=32MB",
                     "-c", "log_min_error_statement=panic", "-c", "log_parameter_max_length_on_error=0",
                     "-c", "fish.instance=" + self.identity], self.environment, log)
            self.owned = True
            for _ in range(160):
                if self.proc.poll() is not None:
                    raise RuntimeError("数据库无法启动")
                try:
                    db = psycopg.connect(**source)
                    break
                except psycopg.OperationalError:
                    time.sleep(.10)
            if db is None:
                raise RuntimeError("等待数据库就绪超时")
        with db:
            db.autocommit = True
            directory, marker = db.execute("select current_setting('data_directory'), current_setting('fish.instance',true)").fetchone()
            if Path(directory).resolve() != self.data.resolve() or marker != self.identity:
                raise RuntimeError("拒绝接管其他数据库实例")
            if self.proc and int((self.data / "postmaster.pid").read_text().split()[0]) != self.proc.pid:
                raise RuntimeError("数据库进程身份变化")
            if not db.execute("select 1 from pg_database where datname=%s", (self.options["dbname"],)).fetchone():
                if self.options["dbname"] != MANAGED or (self.data / "fish-created").exists():
                    raise RuntimeError("数据库缺失，已阻止空库覆盖")
                db.execute("CREATE DATABASE fish_mac")
            (self.data / "fish-created").touch(exist_ok=True)

    def stop(self):
        if self.owned and self.proc:
            self.proc.stop()
        self.owned = False

