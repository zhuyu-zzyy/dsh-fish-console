"""Run exactly one backend child. Receive secrets on inherited pipes, never the command line."""
import base64
import re
import hmac
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import threading
import time
from contextlib import suppress
from functools import partial

from .profile import Profile
from .database import provision


def same(left, right):
    return hmac.compare_digest(left.encode(), right.encode())


def origin_boundary(app, port, secret, cookie):
    from starlette.requests import Request
    from starlette.responses import JSONResponse
    host = "127.0.0.1:" + str(port)

    async def boundary(scope, receive, send):
        if scope["type"] == "lifespan":
            return await app(scope, receive, send)
        if scope["type"] != "http":
            return await send({"type": "websocket.close", "code": 1008})
        req = Request(scope)
        # Uvicorn exposes the bound filename and no peer address for an AF_UNIX connection. Proxy headers are disabled.
        uds = scope.get("client") is None and scope.get("server") == (os.environ["FISH_MAC_BACKEND_SOCKET"], None)
        path = scope["path"]
        device = path.startswith(("/v1/desktop/", "/v1/preview-desktop/"))
        admin = path.startswith("/_app/")
        ok = (req.headers.getlist("host") == [host] and not scope.get("root_path")
              and req.headers.get("origin") in {None, "http://" + host}
              and req.headers.get("sec-fetch-site") in {None, "none", "same-origin"})
        if uds:
            ok = ok and device and not req.headers.get("origin")
            scope = dict(scope, client=("127.0.0.1", 0))
        elif (path.startswith("/v1/settings/desktop/window/") and not path.endswith("/stopSpeech")) or device or not scope.get("client") or scope["client"][0] != "127.0.0.1":
            ok = False
        elif admin:
            ok = ok and same(req.headers.get("x-fish-native", ""), secret)
        else:
            ok = ok and same(req.cookies.get("fish_mac_app", ""), cookie) and (
                path.startswith(("/mac", "/v1/", "/assets/")) or path == "/health")
        if (os.environ.get("FISH_QA") == "1" and req.method not in {"GET","HEAD"}
                and path.startswith(("/v1/settings/dsh", "/v1/settings/perception"))):
            ok = False
        if not ok:
            return await JSONResponse({"detail": "仅限当前应用访问"}, status_code=403)(scope, receive, send)
        return await app(scope, receive, send)
    return boundary


def attach(app, settings, profile, params, pipe, *, preferences=None, boundary=None):
    from fastapi import Depends, HTTPException
    from fastapi.responses import HTMLResponse
    from app.api.mac_center import center_routes, SECTIONS
    from app.crud import qq, companionship, desktop
    from app.schemas.companionship import CompanionOptions, CompanionEdit
    from app.schemas.desktop import PetEdit, PetOptions
    from .preferences import Preferences
    sessions, authorize = app.state.database_sessions, app.state.edit_settings
    owners = app.state.desktop_service
    cookie = secrets.token_urlsafe(48)
    params.setdefault("revoked", threading.Event())
    prefs = (preferences or Preferences)(profile, params, pipe)
    app.include_router(center_routes(sessions, authorize, settings.qq_app_id))

    @app.get("/_app/open")
    def enter(section: str = "home"):
        if section not in SECTIONS:
            raise HTTPException(404)
        ticket = app.state.monitor_sessions.launch_ticket()
        nonce = secrets.token_hex(16)
        html = """<!doctype html><html lang=zh-CN><meta charset=utf-8>
        <meta name=color-scheme content="light dark"><title>小肥鱼</title>
        <p id=message>正在打开控制中心…</p>
        <script src="/assets/browser-session.js"></script><script nonce="%s">
        browserFetch('/v1/browser/session',{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({ticket:'%s'})}).then(r=>{
          if(!r.ok) throw Error(); location.replace('/mac?section=%s')
        }).catch(()=>{document.querySelector('#message').textContent='登录已失效，请关闭后从菜单栏重新打开。'})
        </script></html>""" % (nonce, ticket, section)
        response = HTMLResponse(html, headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'none'; script-src 'self' 'nonce-" + nonce +
            "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'", "X-Frame-Options": "DENY"})
        response.set_cookie("fish_mac_app", cookie, httponly=True, samesite="strict", path="/")
        return response

    def info():
        with sessions() as db:
            pet = desktop.context(db, settings.qq_app_id)
            dnd = bool(companionship.policy(db).options.get("do_not_disturb"))
            status = qq.connection_view(db, settings.qq_app_id)
        win = owners.window.status()
        return prefs.state(app.state.build, app.state.schema_revision, pet, win, dnd, status)

    @app.get("/v1/mac/state", dependencies=[Depends(authorize)])
    def admin_state():
        return info()

    @app.post("/v1/mac/permit", dependencies=[Depends(authorize)])
    def permit(body: dict):
        op, nonce = body.get("name"), body.get("nonce")
        if (op not in ("show","hide","recall","close","mute","dnd","login","diagnostics","backup",
                      "restore","import","folder","logs","restart","export","upgrade")
                or not isinstance(nonce, str) or not re.fullmatch("[A-Fa-f0-9-]{36}", nonce)):
            raise HTTPException(403)
        data = (op + ":" + nonce).encode()
        return {"signature": base64.b64encode(hmac.digest(params["native"].encode(), data, "sha256")).decode()}

    @app.post("/v1/mac/config", dependencies=[Depends(authorize)])
    def configure(body: dict):
        try:
            return prefs.configure(body, owners)
        except ValueError as e:
            raise HTTPException(422, getattr(e, "public", "配置无效，请核对输入和值的范围")) from None
        except Exception:
            raise HTTPException(409, "未保存。请检查本机钥匙串、连接或数据目录。") from None

    @app.get("/_app/pulse")
    def pulse():
        state = info()
        return {k: state[k] for k in ("version", "schema", "build", "dnd", "muted", "kimi_state", "kimi_last",
                                      "qq_state", "pending_restart", "opened", "visible", "needs_setup", "auto_open")}

    @app.post("/_app/change/{op}")
    def change(op: str):
        if op == "mute":
            state = owners.state()
            options = PetOptions(**(state["options"] | {"voice": not state["options"]["voice"]}))
            owners.save(PetEdit(revision=state["revision"], options=options))
            if not options.voice:
                with suppress(Exception):
                    owners.window.request("stopSpeech")
        elif op == "dnd":
            service = app.state.companion_service
            data = service.state()
            options = data["options"].model_dump()
            options["do_not_disturb"] = not options["do_not_disturb"]
            service.configure(CompanionEdit(revision=data["revision"], options=CompanionOptions(**options)))
        else:
            raise HTTPException(404)
        return pulse()
    if boundary:
        return boundary(app, prefs.port(), params["native"], cookie)
    return origin_boundary(app, int(os.environ["FISH_MAC_PORT"]), params["native"], cookie)


def main():
    os.umask(0o077)
    # The manager owns the original listener throughout restarts, preventing rebind races.
    pipe = socket.socket(fileno=int(sys.argv[1]))
    pipe.settimeout(60)
    stream = pipe.makefile("rwb", buffering=0)
    params = json.loads(stream.readline(65536))
    listener = socket.socket(fileno=int(sys.argv[2]))
    p = Profile()
    cfg = p.options()
    url = provision(p, cfg, params["vault"])
    from app.bootstrap import create_app
    from app.core.config import Settings
    from .preferences import NoModel, ObservedKimi, ExclusiveQQ, acquire_qq, check_qq, bound_vault
    import uvicorn

    keys = p.keys()
    revoked = params["revoked"] = threading.Event()
    qq_lock, bot, app_secret = acquire_qq(p, cfg, params["vault"])
    key = "" if p.qa else bound_vault(cfg, params["vault"]).get("kimi_key", "")
    base = cfg.get("kimi_url", Settings.base_url)
    gateway = ObservedKimi(base, key, revoked) if key else NoModel()
    params["gateway"] = gateway
    settings = Settings(url, keys["ingest"], keys["read"], key, base_url=base, qq_app_id=bot,
                        qq_app_secret=app_secret, settings_token=keys["settings"],
                        pet_directory=p.desktop, dsh_directory=p.root / "external-tools")
    app = create_app(settings, model=gateway, start_worker=bool(key), local_maintenance=True,
                     qq_factory=partial(ExclusiveQQ, revoked=revoked))
    app.state.emotion_environment = "development"
    gated = attach(app, settings, p, params, stream)
    uds = socket.socket(socket.AF_UNIX)
    path = Path(os.environ["FISH_MAC_BACKEND_SOCKET"])
    path.unlink(missing_ok=True)
    uds.bind(str(path))
    uds.listen()
    server = uvicorn.Server(uvicorn.Config(gated, proxy_headers=False, server_header=False, access_log=False,
                             log_level="critical", timeout_graceful_shutdown=2, loop="asyncio", ws="none"))

    def watch():
        parent = int(os.environ["FISH_MAC_PARENT"])
        while os.getppid() == parent and not revoked.is_set():
            if qq_lock and not check_qq(revoked):
                break
            time.sleep(.5)
        revoked.set()
        server.should_exit = True
    threading.Thread(target=watch, daemon=True).start()
    try:
        server.run(sockets=[listener, uds])
    finally:
        if qq_lock:
            qq_lock.close()
        path.unlink(missing_ok=True)
        stream.close()
        pipe.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # No DSNs, prompt text, key material or database values in diagnostics.
        import traceback
        print(type(e).__name__, [(Path(fr.filename).name, fr.lineno) for fr in traceback.extract_tb(e.__traceback__)], file=sys.stderr)
        sys.exit(1)

