"""Real browser, real Kimi and native desktop, with a synthetic message and development-only speech."""

import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic

from app.core.config import ROOT
from app.core.db import connect
from app.service.monitor_sessions import MonitorSessions
from check_expression_native import OUT, Studio, capture, until
from start_emotion_dev import BASE, settings

sys.path.insert(0, str(ROOT / ".runtime/browser-qa"))
from check_launcher_login import chrome
from playwright.sync_api import expect, sync_playwright


def main():
    cfg = settings()
    engine, sessions = connect(cfg.database_url)
    studio = Studio()
    output = {}
    try:
        studio.request("/window/open", "POST")
        until(studio.window, lambda w: w.get("geometry", {}).get("docked") is False)
        studio.request("/follow", "PUT", {"scope": "", "enabled": False})
        studio.appearance("main")
        with (
            TemporaryDirectory() as tmp,
            sync_playwright() as pw,
            chrome(pw, Path(tmp)) as browser,
        ):
            page = browser.new_page()
            page.set_viewport_size({"width": 1280, "height": 1100})
            page.emulate_media(color_scheme="light")
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            ticket = MonitorSessions(
                sessions, cfg.admin_token, cfg.settings_token
            ).launch_ticket()
            page.goto(BASE + "/emotions?mode=advanced#launch=" + ticket)
            page.locator("#openLab").click()
            page.locator("#petMode").click()
            expect(page.locator("#petConnection")).to_contain_text("已连接")
            assert len(page.locator("#petFace option").all()) == 16
            page.select_option("#petFace", "shy")
            page.click("#petPose")
            expect(page.locator("#petTimeline")).to_contain_text("害羞")
            page.locator("#petAssets summary").click()
            expect(page.locator("#petResourceList")).to_contain_text("ParamSleepZzz")
            expect(page.locator("#petConnection")).to_contain_text("害羞",timeout=6500)
            page.locator("#lab").screenshot(path=OUT / "studio.png")
            page.click("#petStop")
            expect(page.locator("#petStatus")).to_contain_text("已停止")
            old = studio.window()["metrics"]
            page.check("#petVoice")
            page.click("#petSave")
            until(studio.window, lambda w: w.get("view", {}).get("voice"))
            page.click("#chatMode")
            page.select_option("#chatCompare", "subdued")
            page.check("#pairCheck")
            page.check("#chatConsent")
            page.uncheck("#chatSemantic")
            page.fill(
                "#chatText", "小鱼，你做得真好！17 加 25 等于多少？用一句短话回答。"
            )
            thinking = set()
            page.click("#chatSend")
            start = monotonic()
            while "已完成" not in page.locator("#chatStatus").inner_text():
                thinking.add(studio.window().get("view", {}).get("state"))
                if monotonic() - start > 77:
                    raise AssertionError(page.locator("#chatStatus").inner_text())
                page.wait_for_timeout(120)
            replies = page.locator(".labReply").all_text_contents()
            assert len(replies) == 2 and all(
                "42" in t or "四十二" in t for t in replies
            ), replies
            w = until(
                studio.window,
                lambda w: (
                    w["metrics"]["captions"] > old["captions"]
                    and w["metrics"]["mouth_samples"] > old["mouth_samples"]
                    and w["metrics"]["playbacks"] > old["playbacks"]
                ),
            )
            assert w["metrics"]["last_run"] < 0 and w["metrics"]["last_length"] == len(
                replies[0]
            )
            frame = w["expression"]["frame"]
            assert frame["source"] == "simulation" and frame["reaction"] == "shy", frame
            assert "THINKING" in thinking, thinking
            capture(w, "kimi-native")
            page.locator("#lab").screenshot(path=OUT / "kimi-lab.png")
            output = {
                "developer_model": "kimi-k3",
                "synthetic_replies": replies,
                "primary_run": w["metrics"]["last_run"],
                "native_frame": frame,
                "observed_states": sorted(s for s in thinking if s),
                "generation_cost": page.locator("#chatStatus").inner_text(),
                "native_caption_length": w["metrics"]["last_length"],
                "caption_count_delta": w["metrics"]["captions"] - old["captions"],
                "speech_start_delta": w["metrics"]["playbacks"] - old["playbacks"],
                "mouth_sample_delta": w["metrics"]["mouth_samples"]
                - old["mouth_samples"],
            }
            page.click("#closeLab")
            page.reload()
            page.locator("#openLab").click()
            page.locator("#chatMode").click()
            expect(page.locator("#chatTurns")).to_be_empty()
            assert not page.is_checked("#pairCheck") and not errors, errors
            output.update(
                browser="Chrome", refresh_empty=True, javascript_errors=errors
            )
    finally:
        studio.request("/follow", "PUT", {"scope": "", "enabled": False})
        studio.appearance("main", voice=False)
        until(studio.window, lambda w: w.get("view", {}).get("voice") is False)
        output["dev_voice_after"] = False
        (OUT / "kimi-browser.json").write_text(
            json.dumps(output, ensure_ascii=False, indent=2) + "\n"
        )
        studio.close()
        engine.dispose()
    print(output.get("generation_cost"), "含开发窗口的字幕和口型")


if __name__ == "__main__":
    main()
