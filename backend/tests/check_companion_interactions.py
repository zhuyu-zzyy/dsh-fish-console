"""Drive the settings page with an isolated database, synthetic receipts and no workers."""
from dataclasses import replace
import os
import secrets
import socket
from threading import Thread
import time
from unittest.mock import patch

import httpx
from alembic import command
from alembic.config import Config
from playwright.sync_api import expect, sync_playwright
import uvicorn

from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.db import connect
from app.models.chat import ReplyRun
from app.service.monitor_sessions import MonitorSessions
from check_launcher_login import chrome
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_emotion_dev import OfflineModel
from test_companion_scheduler import fixture, generated, opts, schedule


def run():
    os.umask(0o077)
    with empty_cluster() as work, socket.socket() as listener:
        url = pg_url(work, "runtime_smoke")
        cfg = Settings(url, secrets.token_hex(24), secrets.token_hex(24), "", base_url="https://127.0.0.1:1/v1",
                       settings_token=secrets.token_hex(24), pet_directory=work/"pet", dsh_directory=work/"unused")
        engine, sessions = connect(url)
        with engine.begin() as conn:
            migrations = Config(str(ROOT/"alembic.ini"))
            migrations.attributes["connection"] = conn
            command.upgrade(migrations, "head")
        scheduler, sent = fixture(sessions)
        opts(scheduler, wait_minutes=5)
        past = schedule(scheduler)
        generated(scheduler, past["id"])
        scheduler.tick()
        past = scheduler.finish(past["id"], "end-wait")
        current = schedule(scheduler, "pet")
        generated(scheduler, current["id"])
        scheduler.tick()
        scheduler.window.latest = scheduler.state()["current_task"]["run_id"]
        scheduler.tick()
        current = scheduler.state()["current_task"]
        with sessions() as db:
            room_id = db.get_one(ReplyRun, current["run_id"]).room_id
        # The fixture transport is used even if a route tries to access QQ.
        with patch("app.bootstrap.QQClient", return_value=scheduler.qq):
            app = create_app(replace(cfg, qq_app_id="app", qq_app_secret="fixture"), model=OfflineModel(), start_worker=False)
        listener.bind(("127.0.0.1", 0))
        base = f"http://127.0.0.1:{listener.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="error"))
        thread = Thread(target=server.run, kwargs={"sockets":[listener]}, daemon=True)
        thread.start()
        try:
            with httpx.Client(base_url=base, trust_env=False) as probe:
                for _ in range(75):
                    try:
                        if probe.get("/health").is_success:
                            break
                    except httpx.ConnectError:
                        pass
                    time.sleep(.1)
            with sync_playwright() as pw, chrome(pw, work/"browser") as browser:
                page = browser.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                ticket = MonitorSessions(sessions, cfg.admin_token, cfg.settings_token).launch_ticket()
                page.goto(base+"/admin?channel=qq#launch="+ticket)
                expect(page.locator("#panel")).to_be_visible()
                page.get_by_role("link", name="陪伴设置", exact=True).click()
                page.get_by_role("button", name="主动陪伴", exact=True).click()
                current_panel = page.locator("#coCurrent")
                expect(current_panel).to_contain_text("桌宠已显示字幕")
                expect(current_panel).to_contain_text("等待本人回复")
                expect(current_panel).not_to_contain_text("腾讯")
                expect(page.locator("#coQQ")).to_be_hidden()
                page.get_by_text("最近一次 QQ 主动投递记录", exact=True).click()
                expect(page.locator("#coQQ")).to_contain_text(f"运行 #{past['run_id']}")
                expect(page.locator("#coQQ")).to_contain_text("HTTP 200")
                expect(page.locator("#coQQ")).to_contain_text("已结束等待")
                page.set_viewport_size({"width":390, "height":844})
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
                page.set_viewport_size({"width":1000, "height":760})
                current_panel.evaluate("e => e.previousElementSibling.scrollIntoView()")
                evidence = ROOT/".runtime/acceptance"
                evidence.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=evidence/"companionship-synthetic.png", animations="disabled")
                page.locator("#coWait").fill("15")
                page.on("dialog", lambda dialog: dialog.accept())
                page.get_by_role("button", name="保存陪伴设置").click()
                expect(page.locator("#coWait")).to_have_value("15")
                page.locator("#coRefresh").click()
                expect(current_panel).to_contain_text("等待本人回复")
                page.locator("#coEndWait").click()
                expect(current_panel).to_have_text("当前没有进行中的主动任务。")
                expect(page.locator("#coQQ")).to_contain_text(f"运行 #{past['run_id']}")
                page.get_by_role("link", name="对话监控", exact=True).click()
                page.locator("#channel").select_option("")
                page.get_by_role("button", name=f"私聊 · 会话 #{room_id}", exact=True).click()
                detail = page.locator("#fields")
                for task, result in [(current, "桌宠已显示字幕"), (past, "腾讯已接受")]:
                    page.get_by_role("button", name=f"本机任务已完成 · #{task['run_id']}", exact=True).first.click()
                    expect(detail).to_contain_text(result)
                    expect(detail).to_contain_text("已结束等待")
                    expect(detail).to_contain_text("原文已隐藏")
                    if task["target"] == "pet":
                        expect(detail).not_to_contain_text("QQ HTTP 状态")
                    else:
                        expect(detail).to_contain_text("QQ HTTP 状态")
                        expect(detail).to_contain_text("fixture-trace")
                assert not errors and len(sent) == 1
                assert scheduler.state()["options"].wait_minutes == 15
                print("Browser passed: current pet, historical QQ, preferences, manual close, narrow layout and per-run monitor receipts.")
        finally:
            server.should_exit = True
            thread.join(timeout=10)
            engine.dispose()


if __name__ == "__main__":
    run()
