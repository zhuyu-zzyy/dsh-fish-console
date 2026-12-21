from dataclasses import replace
import os
from pathlib import Path
from urllib.parse import urlsplit

from fastapi.testclient import TestClient
import pytest
from app.bootstrap import create_app
from test_companion_scheduler import fixture


def test_actual_settings_simulator_and_restricted_journal(database, tmp_path):
    pw=pytest.importorskip("playwright.sync_api")
    cfg,db=database
    cfg=replace(cfg,qq_app_id="app",settings_token="s"*32,pet_directory=tmp_path/"pet",dsh_directory=tmp_path/"unused")
    s,sent=fixture(db)
    try:
        s.tick()
        before=s.decisions()
        origin="http://127.0.0.1"
        with TestClient(create_app(cfg,start_worker=False),base_url=origin) as client,pw.sync_playwright() as p:
            monitor={"Authorization":"Bearer "+cfg.admin_token}
            for path in ("companion/decisions", "companion/simulate"):
                call=client.get if path.endswith("decisions") else client.post
                assert call("/v1/settings/"+path,headers=monitor).status_code in {401,403}
            chrome=os.environ.get("FISH_TEST_CHROME") or p.chromium.executable_path
            if not Path(chrome).is_file():pytest.skip("Set FISH_TEST_CHROME to installed Chromium")
            browser=p.chromium.launch(executable_path=chrome)
            try:
                page=browser.new_page(viewport={"width":1080,"height":900},color_scheme="light")
                def serve(route):
                    req=route.request
                    assert urlsplit(req.url).hostname=="127.0.0.1"
                    res=client.request(req.method,urlsplit(req.url).path,content=req.post_data_buffer,headers=req.headers)
                    route.fulfill(status=res.status_code,headers=dict(res.headers),body=res.content)
                page.route("**/*",serve)
                page.goto(origin+"/settings")
                page.locator("#key").fill(cfg.settings_token);page.locator("#unlock button").click()
                page.get_by_role("button",name="主动陪伴",exact=True).click()
                page.locator("#routeLab summary").click()
                button=page.get_by_role("button",name="预演这次决策")
                result=page.locator("#simResult")
                button.click();pw.expect(result).to_contain_text("选择本机桌宠")
                page.select_option("#simMachine","locked");button.click()
                pw.expect(result).to_contain_text("未授权此次 QQ")
                page.check("#simGranted");button.click();pw.expect(result).to_contain_text("选择本人 QQ")
                evidence=os.environ.get("FISH_ROUTING_EVIDENCE")
                if evidence:
                    page.locator("#routeLab").screenshot(path=str(Path(evidence)/"decision-lab.png"))
                page.check("#simWait");button.click();pw.expect(result).to_contain_text("无需调用模型")
                page.locator("#routingHistory summary").first.click()
                pw.expect(page.locator("#coDecisions")).to_contain_text("空闲检查")
                assert s.decisions()==before and not sent and not s.state()["tasks"]
                page.select_option("#coTarget","smart");page.check("#coDnd");page.check("#coMac")
                page.once("dialog",lambda dialog:dialog.accept())
                with page.expect_response(lambda r:r.url.endswith("/v1/settings/companion") and r.request.method=="PUT") as update:
                    page.get_by_role("button",name="保存陪伴设置").click()
                assert update.value.ok
                saved=s.state()["options"]
                assert saved.target=="smart" and saved.mac_activity and saved.do_not_disturb and not saved.smart_qq
            finally:browser.close()
    finally:s.qq.close()

