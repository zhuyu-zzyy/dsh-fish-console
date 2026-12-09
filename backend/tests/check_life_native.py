"""Observe the actual WebKit/Cubism development window, including its scene dwell time."""
import json
import os
import plistlib
from time import monotonic, sleep

from app.core.config import ROOT
from app.stores.pet_window import PetWindow
from check_expression_native import OUT, Studio, capture, until


def main():
    studio = Studio()
    window = PetWindow(ROOT / ".runtime/pet5")
    window.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    geometry = window.directory / "geometry.plist"
    stored = geometry.read_bytes() if geometry.is_file() else None
    original = studio.request()
    if original["window"].get("opened") or original["previewing"] or original["following"]:
        raise RuntimeError("本项实机验收需要空闲的第五阶段专用窗口")
    evidence = []
    try:
        geometry.write_bytes(plistlib.dumps({"DSHFishPetAnchor":"{160, 52}", "DSHFishPetScale":100, "VisualTestWindow":1}))
        os.chmod(geometry,0o600)
        studio.appearance("auto")
        studio.request("/window/open","POST")
        until(studio.window,lambda w:w.get("connected") and w.get("geometry",{}).get("docked") is False,40)
        for minute,phase,scene in ((0,"morning","main"),(180,"day","swing"),(330,"midday","eat_rice"),
                    (480,"afternoon","swing"),(780,"evening","swing"),(990,"night","sleep")):
            started = monotonic()
            body = {"start":"2026-12-09T07:00:00+08:00","scenario":"idle","until_minute":minute}
            studio.action("life",experiment=body)
            def reached(w):
                f = w.get("expression",{}).get("frame") or {}
                return f.get("life")=={"phase":phase,"scene":scene} and f.get("scene")==scene
            until(studio.window,reached,48)
            sleep(.5)
            state = studio.window()
            assert state["view"]["voice"] is False
            capture(state,"native-"+phase)
            frame = state["expression"]["frame"]
            evidence.append({"minute":minute,"phase":phase,"scene":scene,"energy":frame["energy"],
                             "speed":frame["speed"],"reaction":frame["reaction"],"voice":False,
                             "wait_seconds":round(monotonic()-started,2),"window":state["geometry"]["window"]})
        studio.appearance("eat_rice")
        assert studio.frame(scene="eat_rice")["expression"]["frame"]["life"]["phase"] == "night"
        studio.appearance("auto",reduced=True)
        assert studio.frame(scene="main",reduced=True)["expression"]["frame"]["life"]["phase"] == "night"
        studio.action("stop")
        until(studio.window,lambda w:not w.get("expression",{}).get("enabled"))
        (OUT/"native.json").write_text(json.dumps({"observations":evidence,"manual":True,"reduced":True,
                                          "restored_original_idle":True},indent=2))
    finally:
        studio.close()
        opts = original["appearance"]
        cleanup = Studio()
        try:
            cleanup.appearance(opts["scene"],opts["reduced"],opts["voice"])
            if window.status().get("opened"):
                window.request("close")
                until(lambda:(window.directory/"window.sock").exists(),lambda v:not v)
            if stored is None:
                geometry.unlink(missing_ok=True)
            else:
                geometry.write_bytes(stored)
        finally:
            cleanup.close()


if __name__=="__main__":
    main()
