"""Configuration boundary for the native UI. Secrets are committed through the Swift pipe."""
from datetime import datetime
from hashlib import sha256
import hmac
import json
import os
from pathlib import Path
import re
import socket
import threading
from urllib.parse import urlsplit

from app.core.config import Settings
from app.schemas.desktop import PetEdit, PetOptions
from app.stores.kimi import Kimi
from app.stores.model_stream import ModelFailure
from app.stores.pet_window import private_directory
from app.stores.qq import QQClient, QQError
from .profile import atomic, locked, read_private
from .database import external_options

SECRET_KEYS = frozenset({"kimi_key", "qq_secret", "db_password"})
DB_TARGET = ("database_mode", "db_socket", "db_port", "db_name", "db_user")
_legacy_probe = threading.Lock()


def _signature(cfg, key, value):
    """A Keychain entry is only valid for the destination the user approved."""
    if key == "kimi_key":
        destination = cfg.get("kimi_url", Settings.base_url).rstrip("/")
    elif key == "qq_secret":
        destination = cfg.get("qq_app_id", "")
    else:
        destination = [cfg.get(k) for k in DB_TARGET]
    message = json.dumps(["fish-mac-v1", key, destination], separators=(",", ":")).encode()
    return hmac.digest(value.encode(), message, "sha256").hex()


def _signatures(raw):
    try:
        signatures = json.loads(raw.get("target_signature", "{}"))
    except (TypeError, ValueError):
        return {}
    return signatures if isinstance(signatures, dict) else {}


def bound_vault(cfg, raw):
    """Never use an unsigned, stale or partially committed credential."""
    signatures = _signatures(raw)
    valid = {}
    for key in SECRET_KEYS:
        if key != "db_password" and cfg.get("offline_recovery"):
            continue
        value, signature = raw.get(key), signatures.get(key)
        if not isinstance(value, str) or not value or not isinstance(signature, str):
            continue
        if key == "db_password" and cfg.get("database_mode") != "existing":
            continue
        if hmac.compare_digest(_signature(cfg, key, value).encode(), signature.encode()):
            valid[key] = value
    return valid


def _updated_vault(cfg, raw, vault, cleared):
    # Keep unrelated quarantined items intact. Never sign a previously
    # rejected value merely because a different setting changed.
    result = {k:raw[k] for k in SECRET_KEYS - cleared if raw.get(k)}
    result.update(vault)
    if result:
        signatures = _signatures(raw)
        result["target_signature"] = json.dumps({
            k: _signature(cfg, k, v) if k in vault else signatures.get(k, "")
            for k, v in result.items()
        }, separators=(",", ":"), sort_keys=True)
    return result


class NoModel:
    status = "未配置 · 本地模式"
    last = "未调用"
    def estimate(self, *args, **kwargs):
        return None
    def infer(self, *args, **kwargs):
        raise ModelFailure("gateway_not_configured")
    complete = appraise = infer
    def close(self):
        pass


class ObservedKimi(Kimi):
    def __init__(self, base, key, revoked):
        if not authorized_base(base):
            raise ValueError("网关地址无效")
        super().__init__(base, key, "kimi-k3")
        # Covers token estimation, appraisal, streaming and tool continuations.
        async def authorize(_request):
            if revoked.is_set():
                raise ModelFailure("gateway_configuration_changed")
        self.options["event_hooks"] = {"request": [authorize]}
        self.status, self.last = "已配置 · 尚未调用", "未调用"

    def infer(self, *args, **kwargs):
        try:
            result = super().infer(*args, **kwargs)
        except Exception:
            self.status = "上次调用失败"
            raise
        else:
            self.status = "上次调用成功"
            return result
        finally:
            self.last = datetime.now().strftime("%m-%d %H:%M:%S")


def authorized_base(value):
    try:
        url = urlsplit(value)
        if url.port == 0:
            return False
    except ValueError:
        return False
    return (url.scheme == "https" and url.hostname and url.username is None and url.password is None
            and not url.query and not url.fragment and url.path.rstrip("/").endswith("/v1")
            and not re.search(r"[\s\\]", value) and len(value) < 512)


def legacy_in_use():
    # Serialize transient probes made by the watchdog and the HTTP client.
    # Never request data from an older installation.
    with _legacy_probe:
        for port in (18764, 18801):
            with socket.socket() as s:
                try:
                    s.bind(("127.0.0.1", port))
                except OSError:
                    return True
    return False


def acquire_qq(p, cfg, raw):
    values = bound_vault(cfg, raw)
    if p.qa or not cfg.get("qq_enabled") or not values.get("kimi_key"):
        return None, "", ""
    bot = cfg.get("qq_app_id", "")
    if not re.fullmatch("[0-9]{5,24}", bot) or not values.get("qq_secret") or legacy_in_use():
        return None, "", ""
    # Per-account lock is shared even by parallel App installations with different databases.
    root = Path("/private/tmp") / ("fish-mac-qq-%s" % os.getuid())
    try:
        private_directory(root)
        lease = locked(root / sha256(str(int(bot)).encode()).hexdigest())
    except (OSError, ValueError):
        return None, "", ""
    return lease, bot, values["qq_secret"]


def check_qq(revoked):
    if not revoked.is_set() and legacy_in_use():
        revoked.set()
    return not revoked.is_set()


class ExclusiveQQ(QQClient):
    """Use the existing QQ protocol and recheck the lease before egress."""
    def __init__(self, app_id, secret, *, revoked, transport=None):
        super().__init__(app_id, secret, transport)
        self.revoked = revoked
        self._client.event_hooks["request"].append(self.verify)

    def verify(self, request=None):
        if not check_qq(self.revoked):
            raise QQError("qq_account_guard_closed")

    def token(self):
        # Also covers reconnects that would otherwise reuse a cached token.
        self.verify()
        return super().token()


class Invalid(ValueError):
    def __init__(self, message):
        self.public = message
        super().__init__(message)


def _caption_state(pet):
    room = pet.get("owner_room")
    available = bool(room and pet.get("active"))
    shown = available and pet["options"]["source"] == "owner_qq" and pet.get("selected_room") == room
    return {"owner_captions": shown, "caption_available": available,
            "caption_generation": pet.get("owner_generation") if available else None}


def _authorize_captions(owners, enabled, generation):
    from sqlalchemy.orm import sessionmaker
    from app.crud import desktop, identity
    from app.service.desktop import Desktop
    # Keep the identity lock through Desktop.save. A stale page must never grant
    # a newly bound account the previous owner's caption authorization.
    with owners.sessions.begin() as db:
        identity.agent(db, edit=True)
        current = desktop.context(db, owners.app_id)
        state = _caption_state(current)
        if enabled and (not state["caption_available"] or generation != state["caption_generation"]):
            raise Invalid("当前没有有效的本人授权。请确认绑定并刷新后再启用字幕。")
        options = current["options"]
        revision = current["revision"]
        desk = Desktop(sessionmaker(bind=db.connection(), join_transaction_mode="rollback_only"),
                       owners.app_id, owners.window)
        if options["source"] == "owner_qq" and (not enabled or not state["owner_captions"]):
            revision = desk.save(PetEdit(revision=revision, options=PetOptions(**(options | {"source": "home"}))))
        if enabled and not state["owner_captions"]:
            desk.save(PetEdit(revision=revision, options=PetOptions(**(options | {"source": "owner_qq"}))))


class Preferences:
    def __init__(self, profile, params, pipe):
        self.p, self.pipe = profile, pipe
        self.raw = params["vault"]
        self.current = profile.options()
        self.vault = bound_vault(self.current, self.raw)
        self.gateway = params["gateway"]
        self.revoked = params["revoked"]
        self.guard = threading.Lock()

    def state(self, build, schema, pet, win, dnd, qq):
        c = self.p.options()
        view = {k: c.get(k, "") for k in ("db_socket", "db_user", "db_name", "qq_app_id")}
        flags = self.flags()
        statuses = {"ready": "已连接", "connecting": "连接中", "starting": "启动中", "stale": "连接待确认",
                    "stopped": "已停止", "reconnecting": "重新连接中", "disabled": "已关闭"}
        qq_state = statuses.get(qq["state"], "状态未知")
        if not qq["configured"]:
            if c.get("qq_enabled"):
                qq_state = "未启动 · 检查凭证及账号独占"
            elif not self.vault.get("qq_secret"):
                qq_state = "未配置"
        invalid = [k for k in SECRET_KEYS if self.raw.get(k) and not self.vault.get(k)]
        notice = flags.get("notice", "")
        if invalid:
            names = {"qq_secret":"QQ", "kimi_key":"Kimi", "db_password":"数据库"}
            notice = "、".join(sorted(names[k] for k in invalid)) + " 凭证与连接目标不匹配，已停用。请重新填写。"
        return {**view, "version": self.p.version, "build": build, "schema": schema,
                "port": self.port(), "kimi_configured": bool(self.vault.get("kimi_key")),
                "kimi_url": c.get("kimi_url", Settings.base_url), "kimi_state": self.gateway.status,
                "model_available": bool(self.vault.get("kimi_key")) and not isinstance(self.gateway, NoModel),
                "has_kimi_item": bool(self.raw.get("kimi_key")), "has_qq_item": bool(self.raw.get("qq_secret")),
                "kimi_last": self.gateway.last, "qq_configured": bool(self.vault.get("qq_secret")),
                "qq_enabled": bool(c.get("qq_enabled")), "qq_state": qq_state,
                "login": bool(flags.get("login")), "dnd": dnd, "muted": not pet["options"]["voice"],
                "auto_open": pet["options"]["auto_open"],
                "opened": win["opened"], "visible": win["visible"], "directory": str(self.p.root),
                "database_mode": c["database_mode"], "db_port": c.get("db_port", 5432),
                "needs_setup": not c.get("setup_completed"), "pending_restart": self.revoked.is_set(),
                "qa": self.p.qa, "notice": notice, **_caption_state(pet)}

    def flags(self):
        return read_private(self.p.runtime / "app-flags.json", {})

    def port(self):
        return int(os.environ["FISH_MAC_PORT"])

    def write_options(self, config):
        atomic(self.p.options_file, config)

    def configure(self, body, owners):
        with self.guard:
            if self.revoked.is_set():
                raise Invalid("正在切换连接，请稍后重新打开控制中心。")
            return self._configure(body, owners)

    def _apply(self):
        # Stop old credentials being used before the supervisor restarts us.
        self.revoked.set()
        self.pipe.write(b'{"kind":"apply"}\n')

    def _save_vault(self, raw):
        try:
            self.pipe.write(json.dumps({"kind": "vault", "data": raw}).encode() + b"\n")
            answer = json.loads(self.pipe.readline(512))
        except (OSError, ValueError):
            self._apply()
            raise Invalid("未能确认钥匙串保存结果，正在重新读取。") from None
        if not isinstance(answer, dict) or answer.get("ok") is not True:
            raise Invalid("钥匙串写入失败，已取消保存")

    def _configure(self, body, owners):
        booleans = {"clear_kimi", "clear_qq", "qq_enabled", "setup_completed", "owner_captions", "db_initialize"}
        strings = SECRET_KEYS | {"db_name", "db_user", "db_socket", "database_mode", "kimi_url", "qq_app_id"}
        for k, v in body.items():
            if ((k in booleans and isinstance(v, bool)) or (k in {"db_port","caption_generation"} and type(v) is int)
                    or (k in strings and isinstance(v, str) and len(v) <= 1024 and not any(c in v for c in "\r\n\0"))):
                continue
            raise Invalid("不支持这个配置项或输入格式")
        if {"owner_captions", "caption_generation"} & body.keys():
            if "owner_captions" not in body or body.keys() - {"owner_captions", "caption_generation"}:
                raise Invalid("请将字幕授权与连接配置分开保存。")
            _authorize_captions(owners, body["owner_captions"], body.get("caption_generation"))
            return {"notice": "已更新当前桌宠的字幕设置", "pending_restart": False}
        previous = self.p.options()
        if previous != self.current:
            raise Invalid("连接配置已在其他位置更改，请重新启动应用后再修改。")
        config = previous | {k: v for k, v in body.items() if k not in SECRET_KEYS | {"clear_kimi", "clear_qq", "db_initialize"}}
        if config.get("database_mode") not in ("existing", "managed"):
            raise Invalid("请选用内置库或独立的本机 PostgreSQL 库")
        if self.p.qa and any(body.get(k) for k in SECRET_KEYS | {"qq_enabled", "db_initialize"}):
            raise Invalid("隔离验收不接受真实凭证、外连或新库初始化")
        if not authorized_base(config.get("kimi_url", Settings.base_url)):
            raise Invalid("仅接受 HTTPS 的 Kimi K3 网关，路径以 /v1 结尾")
        if body.get("kimi_key") and not re.fullmatch(r"[!-~]+", body["kimi_key"]):
            raise Invalid("请核对网关密钥，不能含空格或非 ASCII 字符")
        if "qq_app_id" in config and config["qq_app_id"] and not re.fullmatch("[0-9]{5,24}", config["qq_app_id"]):
            raise Invalid("请核对 QQ AppID")
        vault = self.vault.copy()
        cleared = set()
        for key in SECRET_KEYS:
            if body.get(key):
                vault[key] = body[key]
        if body.get("kimi_key"):
            config.pop("offline_recovery", None)
        if body.get("clear_kimi"):
            cleared.add("kimi_key")
            vault.pop("kimi_key", None)
            config["qq_enabled"] = False
        if body.get("clear_qq"):
            cleared.add("qq_secret")
            vault.pop("qq_secret", None)
            config.update(qq_enabled=False, qq_app_id="")
        if (self.raw.get("kimi_key") and not body.get("kimi_key") and not body.get("clear_kimi") and
                previous.get("kimi_url", Settings.base_url).rstrip("/") != config.get("kimi_url", Settings.base_url).rstrip("/")):
            raise Invalid("更换网关时须重新填写对应的密钥")
        if vault.get("qq_secret") and not config.get("qq_app_id"):
            raise Invalid("请填写与密钥对应的 QQ AppID")
        if (self.raw.get("qq_secret") and previous.get("qq_app_id") != config.get("qq_app_id")
                and not body.get("qq_secret") and not body.get("clear_qq")):
            raise Invalid("更换 QQ 机器人时须重新填写密钥")
        if config.get("qq_enabled") and not body.get("qq_enabled") and (
                body.get("qq_secret") or not self.vault.get("kimi_key") or not self.vault.get("qq_secret")):
            config["qq_enabled"] = False
        if config.get("qq_enabled") and (not all((config.get("qq_app_id"), vault.get("qq_secret"), vault.get("kimi_key")))
                                         or legacy_in_use()):
            raise Invalid("请确认旧客户端已完全退出，且 QQ 和 Kimi 凭证齐全")
        db_changed = any(previous.get(k) != config.get(k) for k in DB_TARGET)
        if db_changed or body.get("db_password") or body.get("db_initialize"):
            config.pop("db_initialize", None)
            if db_changed and not body.get("db_password"):
                cleared.add("db_password")
                vault.pop("db_password", None)
            if config["database_mode"] == "existing":
                self._verify_database(config, vault, bool(body.get("db_initialize")))
            elif body.get("db_password") or body.get("db_initialize"):
                raise Invalid("内置数据库无需提供外部连接凭证")
        raw = _updated_vault(config, self.raw, vault, cleared) if cleared or self.vault != vault else self.raw
        changed = raw != self.raw
        if changed:
            self._save_vault(raw)
        try:
            if config != previous:
                self.write_options(config)
        except OSError:
            if changed:
                try:
                    self._save_vault(self.raw)
                except (OSError, Invalid):
                    self._apply()
                    raise Invalid("配置落盘失败，旧凭证未能恢复。已暂停连接，需重新核对。") from None
            raise Invalid("配置落盘失败，保留原有设置。") from None
        self.raw, self.vault, self.current = raw, vault, config
        restart = changed or any(previous.get(k) != config.get(k) for k in set(config) - {"setup_completed"})
        if restart:
            self._apply()
        return {"notice": "已保存，正在重启本机服务。请稍后从菜单栏重新打开控制中心。" if restart else "已保存",
                "pending_restart": restart}

    def _verify_database(self, config, vault, allow_empty):
        from .database import check_external
        try:
            options = external_options(config)
            if self.p.qa and Path(options["host"]) != self.p.sockets.resolve():
                raise Invalid("隔离验收只允许使用当前实例的测试库")
            config["db_socket"] = options["host"]
            status = check_external(self.p, config, vault, allow_empty=allow_empty and not self.p.qa)
        except Invalid:
            raise
        except Exception:
            raise Invalid("数据库未保存。请核对本机连接、私有目录、凭证、库版本和空库授权。") from None
        if status == "empty":
            if self.p.qa or not allow_empty:
                raise Invalid("当前未授权初始化空库")
            config["db_initialize"] = True

