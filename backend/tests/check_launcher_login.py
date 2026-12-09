"""Exercise the real pages in Chromium across a real backend and browser restart, using a private fixture."""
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
from app.service.chat import ChatService

sys.path[:0] = [str(ROOT / "scripts"), str(ROOT / "tests"), str(ROOT / ".runtime/browser-qa")]
from playwright.sync_api import expect, sync_playwright
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_monitor import open_console
from test_identity import qq


def seed_bookmark(profile, home):
    folder = profile / "Default"
    folder.mkdir(parents=True)
    roots = {}
    for number, name in enumerate(("bookmark_bar", "other", "synced"), start=1):
        roots[name] = {"type": "folder", "id": str(number), "name": name, "children": [],
                       "date_added": "13300000000000000", "date_modified": "13300000000000000",
                       "guid": f"00000000-0000-4000-a000-{number+1:012d}"}
    roots["bookmark_bar"]["children"].append({"type": "url", "id": "4", "guid": str(uuid4()),
        "date_added": "13300000000000000", "name": "小肥鱼 QQ 监控", "url": home})
    (folder / "Bookmarks").write_text(json.dumps({"roots": roots, "version": 1}, ensure_ascii=False))


def chrome(pw, profile):
    exe = os.environ.get("FISH_TEST_CHROME") or "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    return pw.chromium.launch_persistent_context(profile, executable_path=exe, headless=True,
        args=["--no-first-run", "--disable-sync", "--disable-background-networking"])


def open_bookmark(context, home):
    library = context.new_page()
    library.goto("chrome://bookmarks/?id=1")
    entry = library.locator("bookmarks-item").filter(has_text="小肥鱼 QQ 监控")
    expect(entry).to_have_count(1)
    entry.dblclick()
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        for page in context.pages:
            if page.url == home:
                expect(page.locator("#panel")).to_be_visible()
                return page
        library.wait_for_timeout(100)
    raise AssertionError("The saved bookmark did not open the monitor")


def check_first(context, settings, home, private_text):
    page = context.new_page()
    open_console(settings, home, lambda url: page.goto(url))
    expect(page.locator("#panel")).to_be_visible()
    assert page.url == home
    expect(page.locator("#login")).to_be_hidden()
    expect(page.locator("#timeline")).not_to_contain_text(private_text)
    page.locator("#privatePanel summary").click()
    expect(page.locator("#privateKey")).to_be_hidden()
    page.locator("#privateLogin button").click()
    expect(page.locator("#timeline")).to_contain_text(private_text)
    page.locator("#privateLock").click()
    expect(page.locator("#timeline")).not_to_contain_text(private_text)
    page.clock.install()
    page.locator("#privatePanel summary").click()
    page.locator("#privateLogin button").click()
    expect(page.locator("#timeline")).to_contain_text(private_text)
    page.clock.fast_forward(300_100)
    expect(page.locator("#privateLock")).to_be_hidden()
    expect(page.locator("#timeline")).not_to_contain_text(private_text)
    page.get_by_role("link", name="陪伴设置", exact=True).click()
    expect(page.locator("#panel")).to_be_visible()
    expect(page.locator("#key")).to_be_hidden()
    cookies = [c for c in context.cookies() if c["name"] in {"fish_monitor_session", "fish_settings_session"}]
    assert len(cookies) == 2
    assert all(c["httpOnly"] and c["sameSite"] == "Strict" and
               2591850 < c["expires"] - time.time() <= 2592001 for c in cookies)
    assert page.evaluate("localStorage.length + sessionStorage.length") == 0


def check_bookmarked(context, home):
    page = open_bookmark(context, home)
    expect(page.locator("#login")).to_be_hidden()
    expect(page.locator("#privateLock")).to_be_hidden()
    page.get_by_role("link", name="陪伴设置", exact=True).click()
    expect(page.locator("#panel")).to_be_visible()
    expect(page.locator("#key")).to_be_hidden()
    return page


def main():
    from app.bootstrap import create_app
    os.umask(0o077)
    if sys.argv[1:] == ["serve"]:
        import uvicorn
        uvicorn.run(create_app(start_worker=False), host="127.0.0.1", port=int(os.environ["TEST_PORT"]),
                    access_log=False, log_level="error")
        return
    with empty_cluster() as work, sync_playwright() as pw:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        base = f"http://127.0.0.1:{port}"
        home = base + "/admin?channel=qq"
        db_url = pg_url(work, "runtime_smoke")
        cfg = Settings(db_url, secrets.token_urlsafe(32), secrets.token_urlsafe(32), "",
                       settings_token=secrets.token_urlsafe(32), pet_directory=work/"pet")
        env = dict(os.environ, TEST_PORT=str(port), FISH_DATABASE_URL=db_url, FISH_ADMIN_TOKEN=cfg.admin_token,
                   FISH_INGEST_TOKEN=cfg.ingest_token, FISH_SETTINGS_TOKEN=cfg.settings_token, QQ_APP_ID="",
                   QQ_APP_SECRET="", LLM_API_KEY="", LLM_API_BASE="https://127.0.0.1:1/v1",
                   FISH_PET_DIRECTORY=str(cfg.pet_directory))
        engine, db = connect(db_url)
        migrations = Config(str(ROOT/"alembic.ini"))
        with engine.begin() as conn:
            migrations.attributes["connection"] = conn
            command.upgrade(migrations, "head")
        text = "隔离验收专用的私聊原文"
        qq(ChatService(db), "C2C_MESSAGE_CREATE", "browser-qa", "synthetic", text)
        engine.dispose()
        profile = work/"browser"
        seed_bookmark(profile, home)
        pids = []
        for index in range(2):
            process = subprocess.Popen([sys.executable, "-B", __file__, "serve"], cwd=ROOT, env=env)
            pids.append(process.pid)
            try:
                with httpx.Client(base_url=base, trust_env=False) as client:
                    for _ in range(100):
                        if process.poll() is not None:
                            raise RuntimeError("Temporary backend stopped")
                        try:
                            if client.get("/health").is_success:
                                break
                        except httpx.ConnectError:
                            pass
                        time.sleep(.1)
                    else:
                        raise RuntimeError("Temporary backend unavailable")
                with chrome(pw, profile) as context:
                    if index == 0:
                        check_first(context, cfg, home, text)
                    else:
                        page = check_bookmarked(context, home)
                        page.locator("#lock").click()
                        expect(page.locator("#key")).to_be_visible()
                        page.goto(home)
                        expect(page.locator("#panel")).to_be_visible()
                        page.locator("#logout").click()
                        expect(page.locator("#login")).to_be_visible()
                        page.goto(home)
                        expect(page.locator("#login")).to_be_visible()
            finally:
                process.terminate()
                process.wait(timeout=15)
        assert pids[0] != pids[1]
        print("Real bookmark passed after browser and backend restart. Both cookies: 30 days. "
              "Private text hidden, explicitly revealed, hidden again. Settings lock and logout passed.")


if __name__ == "__main__":
    main()
