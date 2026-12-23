"""Single-document WKWebView shell reusing the same inputs, JS and policies as the web console."""
from pathlib import Path
import sys
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse, HTMLResponse

from app.service.mac_center import MacCenter


ROOT = Path(__file__).parent
SECTIONS = {
    "home": "首页概览", "chat": "对话管理", "role": "角色管理", "pet": "桌宠管理",
    "active": "主动陪伴", "emotion": "情绪管理", "memory": "记忆管理",
    "agent": "Agent 管理", "qq": "QQ 管理", "system": "系统设置", "setup": "初次设置",
}
SAFE_HEADERS = {
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        "connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
    ),
}


def render(section):
    """Compose only pre-packaged templates. No query values, settings or user text are injected."""
    if section not in SECTIONS:
        raise HTTPException(404, "找不到这个控制中心页面")
    shell = (ROOT / "mac-center.html").read_text(encoding="utf-8")
    embedded, styles, scripts = "", "", ""
    if section not in ("home", "setup"):
        base = {"chat": "monitor", "emotion": "emotions"}.get(section, "settings")
        document = (ROOT / (base + ".html")).read_text(encoding="utf-8")
        # Retain the original form IDs, validation, security and privacy handlers.
        head, rest = document.split("<body>", 1)
        _, rest = rest.split("</header>", 1)
        embedded = rest.split("</body>", 1)[0].strip()
        if "<style>" in head:
            styles = "<style>" + head.split("<style>", 1)[1].split("</style>", 1)[0] + "</style>"
        if base == "emotions":
            scripts = ('<script defer src="/assets/emotions.js"></script>'
                       '<script defer src="/assets/emotion-life.js"></script>')
        else:
            before, script = embedded.split("<script>", 1)
            _, after = script.split("</script>", 1)
            embedded = before + f'<script src="/mac/{base}.js"></script>' + after
    embedded = embedded.replace("在本机双击「启动小肥鱼.command」即可进入，也可使用独立设置令牌。", "请重新打开控制中心以更新本机会话。")
    if sys.platform == "win32":
        embedded = embedded.replace("macOS", "Windows").replace("登录 Mac", "登录 Windows")
    return (shell.replace("<!--STYLE-->", styles).replace("<!--PAGE-->", embedded)
            .replace("<!--SCRIPT-->", scripts).replace("{{SECTION}}", section).replace("{{LABEL}}", SECTIONS[section]))


def center_routes(sessions, edit_settings, app_id=""):
    pages = APIRouter(include_in_schema=False)
    service = MacCenter(sessions, app_id)

    @pages.get("/mac")
    def page(section: str = "home"):
        return HTMLResponse(render(section), headers=SAFE_HEADERS)

    @pages.get("/mac/{asset}")
    def asset(asset: str):
        if asset in {"mac-center.css", "mac-center.js"}:
            return FileResponse(ROOT / asset, media_type="text/css" if asset.endswith(".css") else "text/javascript",
                                headers=SAFE_HEADERS)
        if asset in {"settings.js", "monitor.js"}:
            doc = (ROOT / (asset[:-3] + ".html")).read_text(encoding="utf-8")
            script = doc.split("<script>", 1)[1].split("</script>", 1)[0]
            script = script.replace("请再双击「启动小肥鱼.command」", "请重新打开控制中心")
            return Response(script, media_type="text/javascript", headers=SAFE_HEADERS)
        raise HTTPException(404, "找不到这个资源")

    def no_cache(response: Response):
        response.headers["Cache-Control"] = "no-store"

    private = APIRouter(prefix="/v1/mac", dependencies=[Depends(edit_settings), Depends(no_cache)])

    @private.get("/binding")
    def binding():
        return service.binding()

    @private.get("/today")
    def today():
        return service.today()

    @private.get("/recent")
    def recent(recalled: bool = False):
        return service.recent(recalled)

    @private.get("/rooms")
    def rooms(scope: Literal["", "desktop", "qq", "owner", "visitor", "group", "simulator"] = "",
              after: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=200)):
        return service.rooms(scope, after, limit)

    pages.include_router(private)
    return pages
