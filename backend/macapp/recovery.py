"""Local recovery. Work only on an authenticated database and never overwrite its contents."""
import asyncio
from datetime import datetime, timezone
from hashlib import sha256
import hmac
import json
import os
from pathlib import Path
import secrets
import shutil
import stat
import subprocess
import tempfile
import zipfile

from .database import connection, check_external, verify_database, sqlalchemy_url, migrate
from .profile import atomic, read_private

LOCK = "select pg_try_advisory_lock(hashtext('fish.mac.service'))"
PRESERVE = ("messages", "outbox", "reply_runs", "fish_preferences", "fish_emotion_states",
            "fish_roles", "fish_agents", "fish_desktop_preferences")
FORMAT = 1


class RecoveryError(ValueError):
    pass


def fresh_name():
    return datetime.now().strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(4)


def cipher(profile, action, src, dest):
    from app.core.native_runtime import node_executable
    key = hmac.digest(profile.keys()["backup"].encode(), b"FishCompanion/local-pg/v1", "sha256")
    subprocess.run([node_executable(), Path(__file__).with_name("backup.mjs"), action, src, dest],
                   env={"PATH":"/usr/bin:/bin"}, input=key, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   timeout=900, check=True)


def safe_input(value, suffix):
    path = Path(value)
    if not path.is_absolute() or path.suffix != suffix or path.is_symlink():
        raise RecoveryError("请选择原始的 " + suffix + " 文件")
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077 or st.st_size > 64 * 1024**3:
        raise RecoveryError("所选文件必须属于当前用户且不对其他用户开放")
    return path


def pgtool(p, work, opts, name, *args):
    env = {"PATH":"/usr/bin:/bin", "LC_ALL":"C", "HOME":str(work), "PGCONNECT_TIMEOUT":"4",
           "PGHOST":opts["host"], "PGPORT":str(opts["port"]), "PGUSER":opts["user"], "PGDATABASE":opts["dbname"]}
    passwd = work / "login"
    if opts.get("password"):
        password = opts["password"].replace(chr(92), chr(92)*2).replace(":", chr(92)+":")
        if "\n" in password or "\r" in password:
            raise RecoveryError("请重新设置数据库连接凭证")
        with os.fdopen(os.open(passwd, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600),"w") as handle:
            handle.write("*:*:*:*:" + password + "\n")
        env["PGPASSFILE"] = str(passwd)
    try:
        subprocess.run([p.pgbin / name, *args], stdin=subprocess.DEVNULL, cwd=work, env=env,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=900, check=True)
    finally:
        passwd.unlink(missing_ok=True)


def signatures(db):
    """Per-table, order-independent row evidence. Do not export row contents."""
    from psycopg import sql
    db.execute("SET LOCAL TIME ZONE 'UTC'")
    revision, = db.execute("select version_num from public.alembic_version").fetchall()
    rows = {}
    for (name,) in db.execute("select tablename from pg_tables where schemaname='public' order by 1").fetchall():
        digest = sha256()
        count = 0
        query = sql.SQL('SELECT to_jsonb(t)::text COLLATE "C" AS line FROM public.{} t ORDER BY 1').format(sql.Identifier(name))
        with db.cursor(name="fish_verify") as stream:
            stream.execute(query)
            for (text,) in stream:
                digest.update(text.encode()+b"\n")
                count += 1
        rows[name] = [count, digest.hexdigest()]
    return {"schema":revision[0], "tables":rows}


def inspect_db(p, opts):
    import psycopg
    with psycopg.connect(**opts) as db:
        db.execute("set transaction isolation level repeatable read read only")
        verify_database(p, db)
        return signatures(db)


def export_db(p, cfg, opts, work, tag):
    import psycopg
    staging = work / tag
    staging.mkdir(mode=0o700)
    backup = p.backups / (tag+"-"+fresh_name()+".fishdb")
    dump = staging / "data.pg"
    with psycopg.connect(**opts) as db:
        db.execute("set transaction isolation level repeatable read read only")
        if cfg["database_mode"] == "managed":
            verify_database(p, db)
        snapshot = db.execute("select pg_export_snapshot()").fetchone()[0]
        inventory = signatures(db)
        pgtool(p, staging, opts, "pg_dump", "--no-password", "-Fc", "--no-owner", "--no-acl", "--schema=public",
               "--snapshot="+snapshot, "-f", dump)
    pgtool(p, staging, opts, "pg_restore", "--list", dump)
    index = {"format":FORMAT, "origin":cfg["database_mode"], "app":p.version,
             "created":datetime.now(timezone.utc).isoformat(), **inventory}
    with zipfile.ZipFile(staging/"payload","x",compression=zipfile.ZIP_STORED) as z:
        z.writestr("index.json", json.dumps(index, sort_keys=True))
        z.write(dump,"data.pg")
    sealed = staging/"sealed"
    cipher(p,"seal",staging/"payload",sealed)
    with sealed.open("rb") as handle:
        os.fsync(handle.fileno())
    os.link(sealed, backup)
    return backup, inventory


def verified_dump(p, path, work, *, origin="managed"):
    if origin not in {"managed", "existing"}:
        raise RecoveryError("未知备份类型")
    try:
        cipher(p,"open",safe_input(path,".fishdb"),work/"archive")
        with zipfile.ZipFile(work/"archive") as z:
            if z.namelist()!=["index.json","data.pg"] or z.getinfo("index.json").file_size > 1024**2:
                raise ValueError()
            info = json.loads(z.read("index.json"))
            if info["format"] != FORMAT or info["origin"] != origin:
                raise RecoveryError("备份类型不匹配。外部库备份须由数据库管理员离线处理。")
            with z.open("data.pg") as src, (work/"recover.pg").open("xb") as target:
                shutil.copyfileobj(src,target)
            return {k:info[k] for k in ("schema","tables")}
    except RecoveryError:
        raise
    except (ValueError, zipfile.BadZipFile, subprocess.SubprocessError, OSError, KeyError):
        raise RecoveryError("备份认证失败，请使用本次安装创建的完整加密文件") from None


def portable(p, opts, op, path):
    from app.core.db import connect
    from app.schemas.desktop import Appearance, AppearanceEdit, stored_appearance
    from app.stores.pet_window import PetWindow
    from app.service.desktop import Desktop
    engine, sessions = connect(sqlalchemy_url(opts))
    try:
        desk = Desktop(sessions,"",PetWindow(p.desktop))
        current = desk.state()
        fields = set(Appearance.model_fields) - {"voice"}
        options = {k:current["options"][k] for k in fields}
        if op == "export":
            target = p.backups / ("appearance-"+fresh_name()+".fishconfig")
            atomic(target, {"format":FORMAT,"appearance":options})
            return {"file":target.name, "message":"已导出外观偏好。授权、音量、身份和凭证未导出。"}
        data = read_private(safe_input(path,".fishconfig"))
        incoming = stored_appearance(data.get("appearance")) if isinstance(data, dict) else None
        if (not isinstance(incoming, dict) or set(data) != {"format", "appearance"}
                or data["format"] != FORMAT or set(incoming) - fields):
            raise RecoveryError("导入文件只能包含已支持的桌宠外观，不能更改权限、声音或连接")
        merged = Appearance.model_validate({**options, **incoming, "voice": current["options"]["voice"]})
        desk.save(AppearanceEdit(revision=current["revision"],appearance=merged))
        atomic(p.config/"auto-open.json", {"auto_open":merged.auto_open})
        return {"message":"已导入桌宠外观，保留当前声音和授权。"}
    finally:
        engine.dispose()


def upgrade_clone(opts, before):
    from app.core.db import connect
    from app.core.version import SCHEMA_REVISION
    if before["schema"] == SCHEMA_REVISION:
        return
    if before["schema"] not in {"0012_emotion_dialogue","0013_companion_topics","0014_companion_routing"}:
        raise RecoveryError("无法自动升级这个数据库版本")
    engine, _ = connect(sqlalchemy_url(opts))
    try:
        with engine.begin() as conn:
            migrate(conn)
    finally:
        engine.dispose()


def business(inventory):
    return {k:v for k,v in inventory["tables"].items() if k != "monitor_sessions"}


def restore(p, cfg, opts, work, selected, upgrade):
    import psycopg
    from psycopg import sql
    from app.core.version import SCHEMA_REVISION
    if cfg["database_mode"]!="managed":
        raise RecoveryError("已有服务仅可导出备份。恢复和升级需由库管理员在独立副本执行。")
    # Never release the active schema to another copy of this application during cutover.
    with psycopg.connect(**opts,autocommit=True) as live:
        verify_database(p,live)
        if not live.execute(LOCK).fetchone()[0]:
            raise RecoveryError("数据库仍在使用中")
        if not upgrade:
            inventory = verified_dump(p,selected,work)
        before, current = export_db(p,cfg,opts,work,"safety")
        if upgrade:
            inventory = verified_dump(p,before,work)
        target = "fish_mac_restore_" + secrets.token_hex(6)
        live.execute(sql.SQL("CREATE DATABASE {} WITH TEMPLATE template0").format(sql.Identifier(target)))
        copy = opts | {"dbname":target}
        # An explicit schema dump contains CREATE SCHEMA public. template0 already
        # supplies that namespace. Filter just its creation, never clean a target.
        catalog = work/"restore.list"
        pgtool(p,work,copy,"pg_restore","--list","-f",catalog,work/"recover.pg")
        lines = catalog.read_bytes().splitlines(keepends=True)
        catalog.write_bytes(b"".join(line for line in lines if b" SCHEMA - public " not in line))
        pgtool(p,work,copy,"pg_restore","--no-owner","--no-acl","--no-password","--exit-on-error",
               "--single-transaction","-L",catalog,"-d",target,work/"recover.pg")
        restored = inspect_db(p,copy)
        if restored != inventory:
            raise RecoveryError("恢复校验未通过。已保留源库及副本，不执行切换。")
        result = {"safety":before.name,"copy":target,"source_schema":restored["schema"],
                  "verified_tables":len(restored["tables"]),"activated":False}
        if upgrade:
            upgrade_clone(copy,restored)
            migrated = inspect_db(p,copy)
            if migrated["schema"] != SCHEMA_REVISION or any(
                    migrated["tables"].get(k)!=restored["tables"][k] for k in PRESERVE if k in restored["tables"]):
                raise RecoveryError("升级验证失败，未切换数据库")
            result["target_schema"]=migrated["schema"]
            if restored["schema"]==SCHEMA_REVISION:
                return {**result,"message":"已经是当前版本。已备份并在独立库验证恢复，原库继续使用。"}
        # Old backups must not erase later receipts or revive a deleted fact or withdrawn permission.
        if (business(restored)!=business(current) or business(current)!=business(inspect_db(p,opts))
                or (not upgrade and restored["schema"]!=SCHEMA_REVISION)):
            return {**result, "message":"备份已恢复至独立副本。因数据或授权版本存在差异，保留当前库继续运行。"}
        if p.options()!=cfg or live.execute("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() "
                 "AND pid<>pg_backend_pid() AND backend_type='client backend'").fetchone()[0]:
            raise RecoveryError("检测到并发连接或设置变化，不切换当前库")
        with psycopg.connect(**copy) as clone:
            verify_database(p,clone)
            clone.execute("delete from public.monitor_sessions")
        atomic(p.backups/("before-switch-"+fresh_name()+".json"),
               {"database":opts["dbname"],"copy":target,"safety":before.name})
        atomic(p.options_file, cfg | {"managed_db":target})
        return {**result,"activated":True,"message":"恢复及校验完成。已切换至独立副本，原库完整保留。"}


def perform(p, vault, cmd):
    from .preferences import bound_vault
    cfg = p.options()
    trusted = bound_vault(cfg,vault)
    opts = connection(p,cfg,trusted)
    op = cmd["action"]
    if cfg["database_mode"] == "existing":
        check_external(p,cfg,trusted)
    if op in {"import","export"}:
        return portable(p,opts,op,cmd.get("path"))
    with tempfile.TemporaryDirectory(dir=p.backups,prefix=".pending-") as d:
        work=Path(d)
        if op == "backup":
            path, inventory=export_db(p,cfg,opts,work,"data")
            return {"file":path.name, "schema":inventory["schema"],"tables":len(inventory["tables"]),
                    "message":"已生成本机加密数据库备份。请连同本机身份文件分别保管。"}
        if op in {"restore","upgrade"}:
            return restore(p,cfg,opts,work,cmd.get("path"),op=="upgrade")
        raise RecoveryError("未知的维护请求")


async def maintenance(manager,cmd):
    from .supervisor import send
    op=cmd["action"]
    exclusive=op in {"restore","upgrade"}
    result={"action":op,"ok":False}
    try:
        if manager.busy or manager.reload or not manager.cluster or not manager.cluster.owned and exclusive:
            raise RecoveryError("仅可在本机自管库就绪时恢复或升级。")
        if exclusive:
            manager.busy=True
            manager.flags("正在执行离线核验")
            await manager.stop_backend()
        result.update(await asyncio.to_thread(perform,manager.p,manager.vault,cmd))
        result["ok"]=True
    except RecoveryError as e:
        result["message"]=str(e)
    except Exception as e:
        result.update(error=type(e).__name__,message="操作中断，未覆盖源库。请核对文件、空间和连接。")
    finally:
        if exclusive and not manager.reload:
            manager.busy=False
            if not manager.quitting.is_set() and manager.server_job.done():
                manager.server_retries=type(manager.server_retries)()
                manager.server_job=asyncio.create_task(manager.server_loop())
        result["at"]=datetime.now(timezone.utc).isoformat()
        atomic(manager.p.runtime/"maintenance.json",result)
        manager.flags(result["message"])
        send("notice",message=result["message"])
