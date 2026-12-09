"""Drive the real console in Chromium on a synthetic disposable database."""

from datetime import timedelta
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
from uuid import uuid4

import httpx
from alembic import command
from alembic.config import Config

from app.core.config import ROOT, Settings
from app.core.db import connect
from app.schemas.emotion import EmotionEvent, EventKind
from app.schemas.identity import HomeEdit
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.emotion_console import EmotionConsole
from app.service.emotions import EmotionService
from app.service.monitor_sessions import MonitorSessions
from app.utils.clock import now

sys.path[:0] = [str(ROOT / "scripts"), str(ROOT / ".runtime/browser-qa"), str(ROOT / "tests")]
from playwright.sync_api import expect, sync_playwright
from check_launcher_login import chrome
from smoke_agent import empty_cluster
from restore_drill import pg_url
from start_emotion_dev import offline_app
from test_identity import qq


def seed(sessions):
    # The empty-state check has already activated this disposable home workspace.
    start = now() - timedelta(hours=23)
    sequence = [
        (0, EventKind.RELAXATION),
        (4, EventKind.DISCOVERY),
        (8, EventKind.TASK_SUCCEEDED),
        (12, EventKind.USER_DIFFICULTY),
        (17, EventKind.QUIET_BREAK),
        (21, EventKind.KINDNESS),
    ]
    schedule = [(start + timedelta(hours=h), kind) for h, kind in sequence] + [
        (now() - timedelta(seconds=15), EventKind.TASK_SUCCEEDED)
    ]
    for when, kind in schedule:
        EmotionService(sessions, lambda: when).record(
            EmotionEvent(event_id=uuid4(), kind=kind, occurred_at=when, intensity=0.85)
        )
    chat = ChatService(sessions)
    room = qq(chat, "GROUP_AT_MESSAGE_CREATE", "sample", "member", "合成验收消息", room="synthetic-group")
    when = now()
    EmotionService(sessions, lambda: when).record(
        EmotionEvent(event_id=uuid4(), kind="praise", occurred_at=when), run_id=room.run_id
    )
    return next(s["key"] for s in EmotionConsole(sessions).overview()["scopes"] if s["audience"] == "group")


def check_console_layout(page, shot):
    pages = {"对话监控": "#panel", "陪伴设置": "#tabs", "情绪与心情": "#dailyTab"}
    nav = page.get_by_role("navigation", name="主导航")
    for width in (1260, 390):
        page.set_viewport_size({"width": width, "height": 820})
        backgrounds = []
        for theme in ("light", "dark"):
            page.emulate_media(color_scheme=theme)
            views = []
            for title, content in pages.items():
                nav.get_by_role("link", name=title, exact=True).click()
                expect(page.locator(content)).to_be_visible()
                expect(nav.get_by_role("link")).to_have_text(list(pages))
                expect(nav.locator('[aria-current="page"]')).to_have_text(title)
                expect(page.get_by_role("heading", level=1)).to_have_text(title)
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                views.append(page.evaluate("""() => {
                  const rect = e => { const b=e.getBoundingClientRect(); return [b.x,b.y,b.width,b.height].map(Math.round); };
                  const style = selector => getComputedStyle(document.querySelector(selector));
                  return {
                    header: rect(document.querySelector('header')), links: [...document.querySelectorAll('header nav a')].map(rect),
                    mainWidth: rect(document.querySelector('main'))[2], heading: rect(document.querySelector('h1')).slice(0,2),
                    background: style('body').backgroundColor, font: style('h1').font, card: style('.card').borderRadius
                  };
                }"""))
                if width == 1260:
                    shot(page, f"console-{theme}-{page.url.split('/')[-1].split('?')[0]}")
            assert views[0] == views[1] == views[2], (theme, width, views)
            backgrounds.append(views[0]["background"])
        assert backgrounds[0] != backgrounds[1]
    nav.get_by_role("link", name="陪伴设置", exact=True).click()
    tabs = page.get_by_role("navigation", name="设置分类").get_by_role("button")
    panels = ("#agentForm", "#homeForm", "#dshHeading", "#petPane", "#memPane", "#outreachPane", "#screenPane")
    expect(tabs).to_have_count(len(panels))
    for index, panel in enumerate(panels):
        tabs.nth(index).click()
        expect(tabs.nth(index)).to_have_attribute("aria-pressed", "true")
        expect(page.locator(panel)).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), panel
    nav.get_by_role("link", name="情绪与心情", exact=True).click()
    page.emulate_media(color_scheme="light")
    page.set_viewport_size({"width": 1260, "height": 920})


def check(profile, base, out, cfg, sessions, group):
    errors = []

    def observe(page):
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.set_viewport_size({"width": 1260, "height": 920})

    def shot(page, name):
        page.screenshot(path=out / (name + ".png"), animations="disabled")

    trusted = MonitorSessions(sessions, cfg.admin_token, cfg.settings_token)
    with sync_playwright() as pw, chrome(pw, profile) as context:
        page = context.new_page()
        observe(page)
        page.goto(base + "/emotions#launch=" + trusted.launch_ticket())
        expect(page.locator("#mood")).to_have_text("开心")
        expect(page.locator("#environment")).to_have_text("验收库 · 合成样本")
        assert "#" not in page.url
        check_console_layout(page, shot)
        for path in ("/admin?channel=qq", "/settings"):
            page.goto(base + path)
            expect(page.locator("#emotionLink")).to_be_visible()
            page.locator("#emotionLink").click()
            expect(page.locator("#mood")).to_have_text("开心")
        expect(page.locator("#dailyChart canvas")).to_be_visible()
        expect(page.locator("#stories li")).to_have_count(4)
        shot(page, "daily")
        page.locator("#advancedTab").click()
        expect(page.locator("#axes .axis")).to_have_count(5)
        page.reload()
        expect(page.locator("#advancedTab")).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#axes .axis")).to_have_count(5)
        shot(page, "advanced")
        form = page.locator("#trait-curiosity")
        page.locator("#traitsForm").scroll_into_view_if_needed()
        shot(page, "parameters")
        form.fill("41")
        page.locator("#undoTraits").click()
        expect(form).to_have_value("70")
        form.fill("42")
        page.locator("#saveTraits").click()
        expect(page.locator("#profileRev")).to_contain_text("v2")
        page.reload()
        expect(form).to_have_value("42")
        page.locator("#defaultTraits").click()
        expect(form).to_have_value("70")
        page.locator("#undoTraits").click()
        expect(form).to_have_value("42")
        other = context.new_page()
        observe(other)
        other.goto(page.url)
        expect(other.locator("#trait-curiosity")).to_have_value("42")
        form.fill("44")
        other.locator("#trait-curiosity").fill("43")
        other.locator("#saveTraits").click()
        expect(other.locator("#profileRev")).to_contain_text("v3")
        page.locator("#saveTraits").click()
        expect(page.locator("#notice")).to_contain_text("版本冲突")
        page.locator("#undoTraits").click()
        expect(form).to_have_value("43")
        other.close()
        page.locator("#openLab").click()
        expect(page.locator("#previews button")).to_have_count(16)
        page.locator("#labKind").select_option("task_succeeded")
        page.locator("#addStep").click()
        page.locator("#labKind").select_option("user_difficulty")
        page.locator("#stepMin").fill("60")
        page.locator("#addStep").click()
        page.locator("#until").fill("240")
        page.locator("#simulate").click()
        expect(page.locator("#labResults li")).to_have_count(4)
        expect(page.locator("#labResults")).to_contain_text("即时得意")
        page.locator("#previews button").filter(has_text="害羞").click()
        expect(page.locator("#previewDetail")).to_contain_text("受到称赞")
        page.set_viewport_size({"width": 1260, "height": 1160})
        page.locator("#lab").screenshot(path=out / "lab.png", animations="disabled")
        page.locator("#closeLab").click()
        page.set_viewport_size({"width": 1260, "height": 920})
        page.locator("#scope").select_option(group)
        expect(page.locator("#scopeMeta")).to_contain_text("群聊")
        page.reload()
        expect(page.locator("#scope")).to_have_value(group)
        page.locator("#share").click()
        expect(page.locator("#share")).to_have_text("撤销授权")
        page.locator("#debugExpression").select_option("angry")
        page.locator("#minutes").fill("1")
        page.locator("#debugForm button").click()
        expect(page.locator("#cancelDebug")).to_be_visible()
        page.locator("#dailyTab").click()
        expect(page.locator("#signals")).to_contain_text("调试覆盖")
        with chrome(pw, profile.parent / "readonly") as read:
            viewer = read.new_page()
            observe(viewer)
            assert read.request.post(
                base + "/v1/admin/session",
                headers={"Authorization": "Bearer " + cfg.admin_token},
                data={"remember": False},
            ).ok
            viewer.goto(base + "/emotions")
            expect(viewer.locator("#app")).to_be_visible()
            expect(viewer.locator("#scope option")).to_have_count(1)
            expect(viewer.locator("#advancedTab")).to_be_hidden()
            expect(viewer.locator("#limited")).to_be_visible()
            expect(viewer.locator("#signals")).not_to_contain_text("调试覆盖")
            shot(viewer, "readonly")
            page.locator("#advancedTab").click()
            expect(page.locator("#cancelDebug")).to_be_visible()
            page.locator("#cancelDebug").click()
            expect(page.locator("#cancelDebug")).to_be_hidden()
            page.locator("#share").click()
            expect(page.locator("#share")).to_have_text("授权概览")
            viewer.reload()
            expect(viewer.locator("#noScope")).to_contain_text("暂无已授权")
            expect(viewer.locator("#daily")).to_be_hidden()
        page.locator("#scope").select_option("home")
        expect(page.locator("#scopeMeta")).to_contain_text("陪伴主会话")
        page.locator("#toggle").click()
        expect(page.locator("#engineState")).to_have_text("引擎已暂停")
        page.locator("#toggle").click()
        expect(page.locator("#engineState")).to_have_text("引擎运行中")
        page.once("dialog", lambda dlg: dlg.accept())
        page.locator("#reset").click()
        expect(page.locator("#scopeAudit")).to_contain_text("重置状态")
        page.locator("#dailyTab").click()
        expect(page.locator("#mood")).to_have_text("平稳")
        page.locator("#advancedTab").click()
        page.locator("#debugExpression").select_option("shy")
        page.locator("#minutes").fill("1")
        page.locator("#debugForm button").click()
        expect(page.locator("#cancelDebug")).to_be_visible()
        page.locator("#dailyTab").click()
        expect(page.locator("#signals")).to_contain_text("调试覆盖")
        expect(page.locator("#signals")).not_to_contain_text("调试覆盖", timeout=70000)
        expect(page.locator("#signals")).to_contain_text("主要表现")
        page.set_viewport_size({"width": 390, "height": 844})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        shot(page, "mobile")
        assert not errors, errors
    # A second, unseeded installation is covered in the empty-state check in main.
    return {
        "daily": True,
        "advanced": True,
        "lab": True,
        "previews": 16,
        "mobile": True,
        "readonly": True,
        "reload_scope_mode": True,
        "personality_conflict": True,
        "share_revoke": True,
        "real_minute_expiry": True,
        "navigation_from_monitor_and_settings": True,
        "page_errors": errors,
    }


def run():
    os.umask(0o077)
    out = Path(os.environ.get("FISH_CONSOLE_QA_OUTPUT", ROOT.parent / "docs/evidence/emotion-stage2"))
    out.mkdir(parents=True, exist_ok=True)
    with empty_cluster() as work:
        with socket.socket() as port_check:
            port_check.bind(("127.0.0.1", 0))
            port = port_check.getsockname()[1]
        base = "http://127.0.0.1:" + str(port)
        cfg = Settings(
            pg_url(work, "runtime_smoke"),
            secrets.token_urlsafe(30),
            secrets.token_urlsafe(30),
            "",
            settings_token=secrets.token_urlsafe(30),
            pet_directory=work / "unused",
            dsh_directory=work / "dsh",
        )
        engine, sessions = connect(cfg.database_url)
        with engine.begin() as db:
            c = Config(str(ROOT / "alembic.ini"))
            c.attributes["connection"] = db
            command.upgrade(c, "head")
        env = dict(
            os.environ,
            QATEST_DB=cfg.database_url,
            QATEST_PORT=str(port),
            QATEST_READ=cfg.admin_token,
            QATEST_EDIT=cfg.settings_token,
            QATEST_INGEST=cfg.ingest_token,
            QATEST_DIR=str(work),
            PYTHONPATH=str(ROOT),
        )
        process = subprocess.Popen([sys.executable, "-B", __file__, "serve"], cwd=ROOT, env=env)
        try:
            with httpx.Client(base_url=base, trust_env=False) as probe:
                for _ in range(100):
                    if process.poll() is not None:
                        raise RuntimeError("Browser QA server stopped")
                    try:
                        if probe.get("/health").is_success:
                            break
                    except httpx.ConnectError:
                        pass
                    time.sleep(0.12)
            # First open the real page on a clean database with an enabled but unused home.
            svc = AgentSettings(sessions, "")
            svc.update("home", HomeEdit(revision=1, name="空工作区", enabled=True))
            trusted = MonitorSessions(sessions, cfg.admin_token, cfg.settings_token)
            with sync_playwright() as pw, chrome(pw, work / "empty") as browser:
                page = browser.new_page()
                page.set_viewport_size({"width": 1260, "height": 920})
                page.goto(base + "/emotions#launch=" + trusted.launch_ticket())
                expect(page.locator("#mood")).to_have_text("等待第一条记录")
                expect(page.locator("#dailyChart canvas")).to_have_count(0)
                page.screenshot(path=out / "empty.png", animations="disabled")
            group = seed(sessions)
            result = check(work / "browser", base, out, cfg, sessions, group)
            result["empty_state"] = True
            (out / "browser.json").write_text(json.dumps(result, indent=2) + "\n")
            print(json.dumps(result, ensure_ascii=False))
        finally:
            process.terminate()
            process.wait(timeout=20)
            engine.dispose()


if __name__ == "__main__":
    if sys.argv[1:] == ["serve"]:
        import uvicorn

        work = Path(os.environ["QATEST_DIR"])
        cfg = Settings(
            os.environ["QATEST_DB"],
            os.environ["QATEST_INGEST"],
            os.environ["QATEST_READ"],
            "",
            settings_token=os.environ["QATEST_EDIT"],
            pet_directory=work / "unused",
            dsh_directory=work / "dsh",
        )
        uvicorn.run(
            offline_app(cfg, "fixture"),
            host="127.0.0.1",
            port=int(os.environ["QATEST_PORT"]),
            log_level="error",
            access_log=False,
        )
    else:
        run()
