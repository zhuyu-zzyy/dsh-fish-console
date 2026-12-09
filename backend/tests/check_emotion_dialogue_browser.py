"""Real Chrome and the currently running isolated development console; synthetic input only."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import httpx

from app.core.config import ROOT
from app.core.db import connect
from app.core.version import build_id
from app.service.monitor_sessions import MonitorSessions
from start_emotion_dev import BASE, settings

sys.path[:0] = [str(ROOT/".runtime/browser-qa"),str(ROOT/"tests")]
from playwright.sync_api import expect, sync_playwright
from check_launcher_login import chrome

OUT=ROOT.parent/"docs/evidence/emotion-stage3"


def main():
    health=httpx.get(BASE+"/health",trust_env=False).raise_for_status().json()
    assert health["version"]=="1.1.1" and health["schema_revision"]=="0012_emotion_dialogue" and health["build"]==build_id()
    cfg=settings()
    db,s=connect(cfg.database_url)
    with TemporaryDirectory() as tmp, sync_playwright() as pw:
        with chrome(pw,Path(tmp)) as browser:
            page=browser.new_page()
            page.set_viewport_size({"width":1280,"height":1250})
            page.emulate_media(color_scheme="light")
            errors=[]
            page.on("pageerror",lambda exc:errors.append(str(exc)))
            ticket=MonitorSessions(s,cfg.admin_token,cfg.settings_token).launch_ticket()
            page.goto(BASE+"/emotions?mode=advanced#launch="+ticket)
            page.locator("#openLab").click()
            page.locator("#chatMode").click()
            page.select_option("#chatPreset","joy")
            page.select_option("#chatCompare","subdued")
            page.fill("#chatText","17 加 25 等于多少？说出结果，再陪我看纸船下水。")
            page.locator("#chatSend").click()
            expect(page.locator("#chatStatus")).to_contain_text("勾选")
            page.locator("#chatConsent").check()
            page.locator("#chatSend").click()
            expect(page.locator("#chatStatus")).to_contain_text("已完成 1 轮", timeout=65000)
            cards=page.locator(".labResponse")
            assert cards.count()==2
            assert all(("42" in s or "四十二" in s) for s in cards.locator(".labReply").all_text_contents())
            for toggle in cards.locator("summary").all(): toggle.click()
            OUT.mkdir(parents=True,exist_ok=True)
            page.locator("#lab").screenshot(path=OUT/"dialogue-comparison.png")
            texts=cards.locator(".labReply").all_text_contents()
            page.select_option("#chatCompare","")
            page.fill("#chatText","小鱼，你做得真好！")
            page.locator("#chatSend").click()
            expect(page.locator("#chatStatus")).to_contain_text("已完成 2 轮",timeout=40000)
            assert page.locator(".labTurn").count()==2
            page.locator("#lab").screenshot(path=OUT/"dialogue-turns.png")
            page.locator("#closeLab").click()
            page.reload()
            page.locator("#openLab").click()
            page.locator("#chatMode").click()
            expect(page.locator("#chatTurns")).to_be_empty()
            assert not page.is_checked("#chatConsent") and not errors
            evidence={"browser":"Chrome","turns":2,"same_input":texts,"missing_consent_blocked":True,
                      "clear_after_reopen":True,"javascript_errors":errors}
            (OUT/"browser.json").write_text(json.dumps(evidence,ensure_ascii=False,indent=2)+"\n")
            print(json.dumps(evidence,ensure_ascii=False))
    db.dispose()


if __name__=="__main__": main()
