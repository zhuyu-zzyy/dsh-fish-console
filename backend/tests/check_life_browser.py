"""Real browser on port 18787 with a fresh local admin session and synthetic inputs."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from app.core.config import ROOT
from app.core.db import connect
from app.service.monitor_sessions import MonitorSessions
from check_expression_native import OUT, Studio, until
from start_emotion_dev import BASE, settings

sys.path.insert(0,str(ROOT/".runtime/browser-qa"))
from check_launcher_login import chrome
from playwright.sync_api import expect, sync_playwright


def check_native_link(page):
    studio=Studio()
    original=studio.request()
    if original["window"].get("opened") or original["previewing"]:
        raise RuntimeError("需要空闲的第五阶段开发窗口")
    geometry=ROOT/".runtime/pet5/geometry.plist"
    saved=geometry.read_bytes() if geometry.exists() else None
    try:
        page.fill("#lifeStart","2026-12-09T12:45:00+08:00")
        page.fill("#lifeUntil","0")
        page.click("#lifeRun")
        expect(page.locator("#lifePoint")).to_contain_text("午休")
        page.click("#lifePet")
        expect(page.locator("#lifeNotice")).to_contain_text("已把所选时间点发送",timeout=20000)
        studio.request("/window/recall","POST")
        def matching(view):
            frame=view.get("expression",{}).get("frame") or {}
            return frame.get("scene")=="eat_rice" and frame.get("life",{}).get("phase")=="midday"
        state=until(studio.window,matching,50)
        assert not state["view"]["voice"]
        page.click("#lifePetStop")
        expect(page.locator("#lifeNotice")).to_contain_text("已结束")
        until(studio.window,lambda w:not w.get("expression",{}).get("enabled"))
        return {"phase":"midday","scene":"eat_rice","voice":False,"stopped":True}
    finally:
        if studio.window().get("opened"):
            studio.request("/window/close","POST")
            until(lambda:(geometry.parent/"window.sock").exists(),lambda present:not present)
        if saved is None:
            geometry.unlink(missing_ok=True)
        else:
            geometry.write_bytes(saved)
        studio.close()


def main():
    assert BASE.endswith(":18787")
    cfg=settings()
    engine, sessions=connect(cfg.database_url)
    checks=[]
    try:
        with TemporaryDirectory() as tmp, sync_playwright() as pw, chrome(pw,Path(tmp)) as browser:
            page=browser.new_page()
            page.set_viewport_size({"width":1340,"height":1100})
            page.emulate_media(color_scheme="light")
            errors=[]
            page.on("pageerror",lambda error:errors.append(str(error)))
            auth=MonitorSessions(sessions,cfg.admin_token,cfg.settings_token)
            page.goto(BASE+"/emotions?mode=advanced#launch="+auth.launch_ticket())
            page.click("#openLab"); page.click("#lifeMode")
            expect(page.locator("#lifeZone")).to_have_value("Asia/Shanghai")
            page.fill("#lifeStart","2026-12-09T06:00:00+08:00")
            page.get_by_text("组合事件与重启", exact=True).click()
            page.fill("#lifeRestart","720")
            page.get_by_text("组合事件与重启", exact=True).click()
            for days in ("1","7","30"):
                page.select_option("#lifeDays",days)
                with page.expect_response(lambda r:r.url.endswith("/life/simulate")) as response:
                    page.click("#lifeRun")
                data=response.value.json()
                expect(page.locator("#lifeStats")).to_contain_text("重启前后状态一致")
                expect(page.locator("#lifePlot svg")).to_be_visible()
                assert len(data["events"])==int(days)*3
                checks.append({"days":days,"observations":len(data["samples"]),"events":len(data["events"]),
                               "scenes":len(data["scenes"]),"restart":data["restart"]})
                page.locator(".lifeFigure").screenshot(path=OUT/("curve-"+days+".png"))
                if days=="7":
                    page.locator("#lab").screenshot(path=OUT/"browser-week.png")
            page.select_option("#lifeScenario","idle")
            page.fill("#lifeUntil","1440")
            page.click("#lifeRun")
            expect(page.locator("#lifeStats")).to_contain_text("0 个事件")
            page.locator("#lifeCursor").focus()
            page.keyboard.press("Home")
            expect(page.locator("#lifePoint")).to_contain_text("06:00")
            page.emulate_media(color_scheme="dark")
            page.locator("#lifePanel").screenshot(path=OUT/"browser-idle-dark.png")
            linked=check_native_link(page) if "--pet" in sys.argv else None
            page.reload();page.click("#openLab");page.click("#lifeMode")
            expect(page.locator("#lifeResults")).to_be_hidden()
            assert not errors, errors
            (OUT/"browser.json").write_text(json.dumps({"periods":checks,"refresh":True,"errors":errors,"native_link":linked},indent=2))
    finally:
        engine.dispose()


if __name__=="__main__":
    main()
