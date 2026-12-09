"""Exercise only the separate emotion studio. Capture the single numbered native window."""

import json
import shutil
from time import monotonic, sleep

import httpx
from app.core.config import ROOT
from app.schemas.emotion import Expression
from start_emotion_dev import BASE, settings

OUT = ROOT.parent / "docs/evidence/emotion-stage5"
PATH = "/v1/settings/emotions/pet"


def until(read, predicate, seconds=12):
    deadline = monotonic() + seconds
    last = {}
    while monotonic() < deadline:
        last = read()
        if predicate(last):
            return last
        sleep(0.13)
    raise AssertionError("开发窗口等待超时 " + str(last))


class Studio:
    def __init__(self):
        assert BASE == "http://127.0.0.1:18787"
        self.client = httpx.Client(
            base_url=BASE,
            trust_env=False,
            timeout=80,
            headers={"Authorization": "Bearer " + settings().settings_token},
        )
        self.lease = None

    def request(self, route="", method="GET", body=None):
        r = self.client.request(method, PATH + route, json=body)
        r.raise_for_status()
        return r.json()

    def action(self, op, **values):
        row = self.request(
            "/preview", "POST", dict(action=op, lease=self.lease, **values)
        )
        self.lease = row.get("lease")
        return row

    def window(self):
        return self.request()["window"]

    def appearance(self, scene, reduced=False, voice=False):
        row = self.request()
        return self.request(
            "/appearance",
            "PUT",
            {"scene": scene, "reduced": reduced, "voice": voice, "revision": row["revision"]},
        )

    def frame(self, **expected):
        return until(
            self.window,
            lambda x: all(
                (x.get("expression", {}).get("frame") or {}).get(k) == v
                for k, v in expected.items()
            ),
        )

    def close(self):
        if self.lease:
            self.action("stop")
        self.client.close()


def capture(state, name):
    assert state["connected"] and state["visible"]
    number = state["geometry"]["window"]
    assert isinstance(number, int) and number > 0
    from app.stores.pet_window import PetWindow

    window = PetWindow(ROOT / ".runtime/pet5")
    target = window.directory / "preview.png"
    before = target.stat().st_mtime_ns if target.exists() else 0
    window.request("studioSnapshot")
    until(
        lambda: target.stat().st_mtime_ns if target.exists() else 0,
        lambda ts: ts > before,
    )
    shutil.copyfile(target, OUT / (name + ".png"))
    assert (OUT / (name + ".png")).stat().st_size > 1500


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    studio = Studio()
    evidence = {"faces": {}, "scenes": {}, "decay": [], "performance": {}}
    try:
        studio.request("/window/open", "POST")
        until(studio.window, lambda w: w.get("geometry", {}).get("docked") is False)
        studio.appearance("main")
        until(studio.window, lambda w: w.get("connected"))
        for emotion in Expression:
            key = emotion.value
            studio.action("pose", expression=key, intensity=1)
            studio.frame(scene="main", reaction=key)
            sleep(0.65)
            state = studio.window()
            capture(state, "face-" + key)
            f = state["expression"]["frame"]
            evidence["faces"][key] = {
                "parameters": f["parameters"],
                "speed": f["speed"],
                "window": state["geometry"]["window"],
            }
        for scene in ["main", "swing", "eat_rice", "sleep"]:
            studio.appearance(scene)
            w = studio.frame(scene=scene)
            sleep(0.45)
            w = studio.window()
            capture(w, "scene-" + scene)
            t = monotonic()
            first = w["expression"]["frames"]
            sleep(0.9)
            w = studio.window()
            evidence["performance"][scene] = round(
                (w["expression"]["frames"] - first) / (monotonic() - t), 1
            )
            evidence["scenes"][scene] = {
                "native": w["view"]["scene"],
                "parameters": w["expression"]["frame"]["parameters"],
            }
        studio.appearance("main")
        for op, values in (
            ("reset", {}),
            ("event", {"event": "praise", "intensity": 1}),
            ("advance", {"minutes": 2}),
            ("advance", {"minutes": 8}),
        ):
            row = studio.action(op, **values)
            w = studio.frame(scene="main", reaction=row["snapshot"]["reaction"])
            evidence["decay"].append(
                {k: row[k] for k in ("snapshot", "mood_valence", "simulated_at")}
            )
        assert [v["snapshot"]["reaction"] for v in evidence["decay"]][0:2] == [
            "natural",
            "shy",
        ]
        assert evidence["decay"][-1]["snapshot"]["reaction"] == "natural"
        assert (
            evidence["decay"][-1]["mood_valence"] > evidence["decay"][0]["mood_valence"]
        )
        studio.appearance("swing", reduced=True)
        studio.action("pose", expression="excited")
        f = studio.frame(scene="swing", reaction="excited", reduced=True)["expression"][
            "frame"
        ]
        assert "ParamAngleY" not in f["parameters"]
        evidence["reduced"] = f
        sleep(1)
        before = studio.window()
        studio.request("/window/hide", "POST")
        studio.action("pose", expression="worried")
        studio.request("/window/open", "POST")
        after = studio.frame(scene="swing", reaction="worried", reduced=True)
        assert (
            before["metrics"]["captions"] == after["metrics"]["captions"]
            and before["expression"]["pulses"] == after["expression"]["pulses"]
        )
        evidence["reconnect"] = {
            "pulses_before_after": [
                before["expression"]["pulses"],
                after["expression"]["pulses"],
            ],
            "captions_before_after": [
                before["metrics"]["captions"],
                after["metrics"]["captions"],
            ],
        }
        oldpid = after["pid"]
        studio.request("/window/close", "POST")
        until(studio.window, lambda w: not w.get("opened"))
        studio.request("/window/open", "POST")
        w = studio.frame(scene="swing", reaction="worried", reduced=True)
        assert (
            w["pid"] != oldpid
            and w["expression"]["pulses"] == 0
            and w["metrics"]["captions"] == 0
        )
        evidence["restart"] = {
            "old_pid": oldpid,
            "new_pid": w["pid"],
            "historical_pulses": 0,
            "historical_captions": 0,
            "scene": w["view"]["scene"],
        }
        studio.action("stop")
        idle = until(
            studio.window, lambda w: w.get("expression", {}).get("enabled") is False
        )
        evidence["stopped"] = {
            "state": idle["view"]["state"],
            "expression_active": False,
        }
        studio.appearance("main")
        print("实机验收", len(evidence["faces"]), list(evidence["scenes"]), flush=True)
    finally:
        (OUT / "native.json").write_text(
            json.dumps(evidence, ensure_ascii=False, indent=2, default=str) + "\n"
        )
        studio.close()


if __name__ == "__main__":
    main()
