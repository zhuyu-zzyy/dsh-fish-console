"""Exercise the actual sharing controls using the isolated backend and Chromium."""
from dataclasses import replace
import os
from pathlib import Path
from urllib.parse import urlsplit
from fastapi.testclient import TestClient
import pytest

from app.bootstrap import create_app
from test_companion_topics import setup_topics, native


def test_browser_topic_consent_cancel_enable_continue_revoke(database, tmp_path):
    pw=pytest.importorskip("playwright.sync_api")
    cfg,db=database
    cfg=replace(cfg,qq_app_id="app",settings_token="s"*32,pet_directory=tmp_path/"pet",dsh_directory=tmp_path/"dsh")
    scheduler,settings,_=setup_topics(db)
    origin="http://127.0.0.1"
    try:
        with TestClient(create_app(cfg,start_worker=False),base_url=origin) as client,pw.sync_playwright() as p:
            chrome=os.environ.get("FISH_TEST_CHROME") or p.chromium.executable_path
            if not Path(chrome).is_file(): pytest.skip("Set FISH_TEST_CHROME to a local Chromium")
            browser=p.chromium.launch(executable_path=chrome)
            try:
                page=browser.new_page(viewport={"width":1200,"height":850})
                def serve(route):
                    req=route.request
                    res=client.request(req.method,urlsplit(req.url).path,content=req.post_data_buffer,headers=req.headers)
                    route.fulfill(status=res.status_code,headers=dict(res.headers),body=res.content)
                page.route("**/*",serve)
                page.goto(origin+"/settings")
                page.locator("#key").fill(cfg.settings_token)
                page.locator("#unlock button").click()
                page.get_by_role("button",name="主动陪伴",exact=True).click()
                page.locator("#sharingPanel summary").click()
                toggle=page.locator("#sharingToggle")
                pw.expect(toggle).to_be_enabled()
                page.once("dialog",lambda dialog:dialog.dismiss())
                toggle.click()
                assert not settings.read()["enabled"]
                page.once("dialog",lambda dialog:dialog.accept())
                toggle.click()
                pw.expect(toggle).to_have_text("撤销共享")
                native(scheduler,"新建话题 合成浏览器数据")
                page.locator("#coRefresh").click()
                topic=settings.read()["topics"][0]["id"]
                pw.expect(page.locator("#sharingCommand")).to_contain_text("续聊 "+topic)
                if dest:=os.getenv("FISH_TOPIC_SCREENSHOT"):
                    page.locator("#sharingPanel").screenshot(path=dest)
                toggle.click()
                pw.expect(toggle).to_have_text("开启共享")
                pw.expect(page.locator("#sharingCommand")).to_be_hidden()
                assert not settings.read()["enabled"]
            finally:
                browser.close()
    finally:
        scheduler.qq.close()

