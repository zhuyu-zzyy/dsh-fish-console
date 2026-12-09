"""Native fallback matrix, rapid changes, live reset and switch-off in the isolated studio."""

import json
from time import monotonic, sleep

from app.schemas.emotion import Expression
from check_expression_native import OUT, Studio, until


def main():
    s = Studio()
    result = {"matrix": {}}
    base = "/v1/settings/emotions"
    try:
        s.request("/window/open", "POST")
        until(
            s.window,
            lambda w: (
                w.get("connected") and w.get("geometry", {}).get("docked") is False
            ),
        )
        for scene in ("swing", "eat_rice", "sleep"):
            s.appearance(scene)
            result["matrix"][scene] = {}
            for e in Expression:
                s.action("pose", expression=e.value, intensity=0.9)
                w = s.frame(scene=scene, reaction=e.value)
                f = w["expression"]["frame"]
                assert f["scene"] == scene and f["reaction"] == e.value
                assert bool(f["parameters"]) == (scene != "sleep"), (scene, e.value)
                assert not any(
                    k.startswith("ParamEyeBall") or k == "ParamMouthOpenY"
                    for k in f["parameters"]
                )
                result["matrix"][scene][e.value] = {
                    "applied": list(f["parameters"]),
                    "strength": f["strength"],
                }
        s.appearance("main")
        s.action("pose", expression="natural")
        before = s.frame(scene="main", reaction="natural")["expression"]
        start = monotonic()
        for e in list(Expression)[:12]:
            s.action("pose", expression=e.value, intensity=1)
            sleep(0.025)
        after = s.frame(scene="main", reaction=list(Expression)[11].value)["expression"]
        result["burst"] = {
            "inputs": 12,
            "elapsed_ms": round((monotonic() - start) * 1000),
            "face_switches": after["switches"] - before["switches"],
            "pulses": after["pulses"] - before["pulses"],
            "last_scene": after["frame"]["scene"],
        }
        assert result["burst"]["face_switches"] <= 3 and result["burst"]["pulses"] <= 1
        policy = s.client.get(base).raise_for_status().json()
        assert policy["enabled"]
        try:
            s.client.put(
                base + "/engine",
                json={"revision": policy["policy_revision"], "enabled": False},
            ).raise_for_status()
            w = until(
                s.window, lambda w: w.get("expression", {}).get("enabled") is False
            )
            result["disabled"] = {
                "state": w["view"]["state"],
                "view": w["view"]["scene"],
                "voice": w["view"]["voice"],
            }
            assert not w["view"]["voice"]
        finally:
            r = s.client.get(base).raise_for_status().json()
            if not r["enabled"]:
                s.client.put(
                    base + "/engine",
                    json={"revision": r["policy_revision"], "enabled": True},
                ).raise_for_status()
        s.lease = None
        assert not s.request()["following"] and not s.request()["previewing"]
    finally:
        (OUT / "native-matrix.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2) + "\n"
        )
        s.close()
    print({k: list(v) if k == "matrix" else v for k, v in result.items()})


if __name__ == "__main__":
    main()
