"""Run the exact development helper, isolated from the application and all channels."""
import asyncio
import json
import os
from pathlib import Path
import plistlib
import sys
import tempfile

FACES = ("happy gentle calm excited shy surprised curious proud worried sad disappointed "
         "angry resigned sleepy lazy natural").split()


async def check(app, output, temp):
    assert plistlib.loads((app / "Contents/Info.plist").read_bytes())["CFBundleIdentifier"].endswith(".dev")
    avatar = app / "Contents/Resources/Core/lib/avatar"
    geom = temp / "geometry.plist"
    geom.write_bytes(plistlib.dumps({"VisualTestWindow": 1}))
    env = {key: os.environ[key] for key in ("PATH", "LANG", "TMPDIR", "HOME", "USER") if key in os.environ}
    env.update(FISH_PET_GEOMETRY=str(geom), FISH_APP_WINDOW="main", FISH_QA="1", FISH_SCENE_TRACE="1")
    proc = await asyncio.create_subprocess_exec(
        str(app / "Contents/Helpers/FishPet"), str(avatar), env=env, cwd=temp,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
    generation = 0
    events, samples = [], []

    async def send(kind, **fields):
        proc.stdin.write((json.dumps(dict(kind=kind, generation=generation, **fields))+"\n").encode())
        await proc.stdin.drain()

    async def read(kind):
        while True:
            data = json.loads(await asyncio.wait_for(proc.stdout.readline(), 6))
            events.append(data)
            assert data["kind"] not in {"error", "speak", "speech"}, data
            if data["kind"] == kind:
                return data

    async def bind(scene):
        nonlocal generation
        generation += 1
        await send("bind", name="QA", chatEnabled=True, chatIdentity=["qa"], offline=False,
                   desktopByDefault=True, voice=False, preferences=dict(
                       scale=50, scene=scene, voice=False, reduced=False,
                       expression="content" if scene in retired else "auto"))
        await send("recall")

    async def expression(seq, reaction, target, life):
        await send("expression", seq=seq, epoch=1, source="simulation", sync=True, pulse=False,
                   value=dict(mood="settled", reaction=reaction, strength=.8, energy=90,
                              life=dict(phase="midday", scene=life)))
        for _ in range(45):
            await asyncio.sleep(.09)
            await send("expressionMetrics")
            metrics = (await read("expressionMetrics"))["metrics"]
            frame = metrics.get("frame") or {}
            if metrics["seq"] == seq and frame.get("scene") == target and frame.get("reaction") == reaction:
                assert (life in retired) == ("life" not in frame), frame
                assert not metrics["pulses"]
                samples.append(frame)
                return
        raise AssertionError((target, reaction, metrics))

    retired = ("swing", "eat_rice")
    try:
        await read("ready")
        for stale in retired:
            await bind(stale)
            await send("petCommand", name="scene:"+stale)
            await expression(1, "happy", "main", stale)
        assert not any(e["kind"] == "appearanceChange" for e in events)
        for scene in ("sleep", "main"):
            await send("petCommand", name="scene:"+scene)
            assert (await read("appearanceChange"))["change"] == {"scene": scene}
            await bind(scene)
            for i, reaction in enumerate(FACES, 1):
                await expression(i, reaction, scene, "main")
                # Sleep has no face controls. It must not inherit main's face deltas.
                assert bool(samples[-1]["parameters"]) == (scene == "main")
        assert len({(row["scene"], row["reaction"]) for row in samples}) == 2 * len(FACES) == 32
        for i, state in enumerate(("started", "model", "tool", "tool_done", "completed"), 1):
            await send("activity", selected=True, id=i, run=21, state=state, text="合成测试" if i==5 else "")
        assert (await read("captioned"))["length"] == 4
        await bind("main")
        await expression(1, "gentle", "main", "main")
        assert sum(e["kind"] == "captioned" for e in events) == 1
        resources = [e for e in events if e["kind"] == "resource"]
        for r in resources:
            assert r["bytes"] > 0 and (avatar / r["path"]).stat().st_size == r["bytes"], r
            assert not any(old in r["path"].split("/") for old in retired), r
        paths = {r["path"] for r in resources}
        assert {"model/fish.model3.json", "scenes/sleep/sleep.model3.json",
                "scenes/expressions/closed.exp3.json"} <= paths, sorted(paths)
        assert sum(p.endswith(".moc3") for p in paths) == 2
        print("PASS", len(resources), "requests", len(paths), "unique", len(samples), "frames checked")
    finally:
        proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 3)
        except TimeoutError:
            proc.kill()
            await proc.wait()
        output.write_text(json.dumps(dict(events=events, samples=samples), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("enable assertions")
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as root:
        asyncio.run(check(Path(sys.argv[1]).resolve(), Path(sys.argv[2]), Path(root)))
