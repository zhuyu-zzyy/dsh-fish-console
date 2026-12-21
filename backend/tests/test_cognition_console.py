from dataclasses import replace
import os
from pathlib import Path
from urllib.parse import urlsplit

from fastapi.testclient import TestClient
import pytest
from app.bootstrap import create_app
from app.service.preference_memory import MemoryEngine
from test_companion_cognition import record
from test_companion_topics import setup_topics
from test_preference_memory import grant


def test_admin_only_budget_and_use_choices_in_browser(database,tmp_path):
    chromium=pytest.importorskip("playwright.sync_api")
    cfg,db=database
    cfg=replace(cfg,qq_app_id="app",settings_token="s"*32,pet_directory=tmp_path/"pet",dsh_directory=tmp_path/"unused")
    s,_,sent=setup_topics(db)
    try:
        mem=MemoryEngine(db,"app");grant(mem,store=True,recall=True)
        item=record(mem,"合成里程碑 · 蓝帆验收")
        origin="http://127.0.0.1"
        with TestClient(create_app(cfg,start_worker=False),base_url=origin) as client,chromium.sync_playwright() as p:
            monitor={"Authorization":"Bearer "+cfg.admin_token}
            admin={"Authorization":"Bearer "+cfg.settings_token}
            route="/v1/settings/companion/cognition"
            for path,method in [(route,client.get),(route,client.put),("/v1/settings/companion/context-budget",client.post)]:
                assert method(path,headers=monitor).status_code in (401,403)
            base=client.get(route,headers=admin).json()
            target=next(t for t in base["targets"] if t["target"]=="greeting:qq")
            payload={"scope":base["scope"],"target":target["target"],"revision":target["revision"],"memories":{item["id"]:9}}
            assert client.put(route,headers=admin,json=payload).status_code==409
            assert client.put(route,headers=admin,json=payload|{"mood":True}).status_code==422
            browser=p.chromium.launch(executable_path=os.environ.get("FISH_TEST_CHROME") or p.chromium.executable_path)
            try:
                page=browser.new_page(viewport={"width":1040,"height":860},color_scheme="light")
                def serve(r):
                    req=r.request
                    assert urlsplit(req.url).hostname=="127.0.0.1"
                    result=client.request(req.method,urlsplit(req.url).path,content=req.post_data_buffer,headers=req.headers)
                    r.fulfill(status=result.status_code,headers=dict(result.headers),body=result.content)
                page.route("**/*",serve)
                page.goto(origin+"/settings")
                page.locator("#key").fill(cfg.settings_token);page.locator("#unlock button").click()
                page.get_by_role("button",name="主动陪伴",exact=True).click()
                page.locator("#cognitionPanel summary").click()
                box=page.get_by_role("checkbox",name="合成里程碑 · 蓝帆验收")
                chromium.expect(box).not_to_be_checked();box.check()
                page.once("dialog",lambda dlg:dlg.accept())
                page.locator("#cogSave").click()
                chromium.expect(page.locator("#cogStatus")).to_contain_text("已保存")
                assert client.get(route,headers=admin).json()["targets"][0]["memories"]=={item["id"]:1}
                assert client.put(route,headers=admin,json=payload|{"memories":{}}).status_code==409
                page.locator("#budgetPanel summary").click()
                result=page.locator("#budgetResult")
                chromium.expect(result).to_contain_text("输入上限 2048")
                page.select_option("#budgetPurpose","task");page.select_option("#budgetLimit","16384")
                chromium.expect(result).to_contain_text("输入上限 8192")
                dest=os.environ.get("FISH_COGNITION_EVIDENCE")
                if dest:
                    page.locator("#budgetPanel").screenshot(path=str(Path(dest)/"budget.png"))
                    page.locator("#cognitionPanel").screenshot(path=str(Path(dest)/"purpose-consent.png"))
                page.locator("#cognitionPanel summary").click();chromium.expect(box).to_have_count(0)
                page.locator("#cognitionPanel summary").click();chromium.expect(box).to_be_checked()
                assert not s.state()["tasks"] and not sent
            finally:browser.close()
    finally:s.qq.close()
