"""Run the compiled app renderer against a synthetic private Unix feed.

Usage: python tests/macos/test_pet_native.py path/to/FishPet private-output-dir
Only the renderer's own WKWebView is saved. No desktop capture permissions.
"""
import asyncio
import json
import os
from pathlib import Path
import plistlib
import shutil
import sys
import tempfile
from time import monotonic

from test_pet_host import settings
from app.schemas.desktop import Appearance
from app.stores.pet_window import PetWindow, device_key


async def exercise_window(root, out):
    window = PetWindow(root / "desktop")
    window.directory.mkdir(mode=0o700)
    (window.directory / "geometry.plist").write_bytes(plistlib.dumps({"VisualTestWindow": 1}))
    state = lambda: asyncio.to_thread(window.status)
    call = lambda name: asyncio.to_thread(window.action, name)
    packet = {
        "kind":"bind", "revision":1, "name":"小肥鱼",
        "options":Appearance(auto_open=True,scale=50).model_dump(),
        "chat_enabled":True, "owner_generation":0, "chat_scope":[0,"synthetic",1,1]
    }
    feed = asyncio.Queue()
    methods = []
    clients = set()

    async def handler(reader, writer):
        try:
            req = await reader.readuntil(b"\r\n\r\n")
            assert b"Bearer " + device_key(window.directory).encode() in req
            line = req.split(b"\r\n")[0].decode()
            methods.append(line)
            assert line == "GET /v1/desktop/live HTTP/1.1", line
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\n\r\n")
            clients.add(writer)
            while True:
                writer.write(json.dumps(packet).encode() + b"\n")
                await writer.drain()
                while True:
                    try:
                        revision = await asyncio.wait_for(feed.get(), .5)
                        if revision is None:
                            return
                        break
                    except TimeoutError:
                        writer.write(b'{"kind":"heartbeat"}\n')
                        await writer.drain()
        except (OSError, EOFError):
            pass
        finally:
            clients.discard(writer)
            writer.close()

    async def wait_for(predicate, seconds=8):
        start = monotonic()
        while monotonic()-start < seconds:
            data = await state()
            if predicate(data): return data
            await asyncio.sleep(.08)
        raise AssertionError(data)

    async def capture(name):
        target = window.directory / "preview.png"
        target.unlink(missing_ok=True)
        await asyncio.sleep(.35)
        await call("studioSnapshot")
        for _ in range(30):
            if target.is_file():
                check = out / (name + ".png")
                shutil.copyfile(target,check)
                assert check.stat().st_size > 3000, name
                return
            await asyncio.sleep(.1)
        raise AssertionError("missing preview")

    start = monotonic()
    data = {}
    try:
        initial = await call("open")
        assert not initial["connected"] and initial["scale"] == 50 and initial["muted"]
        data["opened_seconds"] = round(monotonic()-start, 3)
        data["initial"] = initial
        assert (await call("open"))["pid"] == initial["pid"]
        await capture("offline")
        server = await asyncio.start_unix_server(handler,path=os.environ["FISH_MAC_BACKEND_SOCKET"])
        try:
            await wait_for(lambda s:s["connected"])
            for idx,scene in enumerate(("main","swing","eat_rice","sleep"),2):
                packet["revision"] = idx
                packet["options"].update(scene=scene)
                await feed.put(idx)
                data[scene] = await wait_for(lambda s:s.get("view",{}).get("mode")==scene and s.get("scene")==scene)
                await capture(scene)
            await call("chat")
            await capture("local-chat")
            await call("collapse")
            await call("settings")
            await capture("settings")
            await call("collapse")
            await call("hide")
            assert (await asyncio.to_thread(window.routing_presence)) == "offline"
            await call("recall")
            restored = await wait_for(lambda s:s["visible"] and s["connected"])
            assert restored["pid"] == initial["pid"]
            assert restored["metrics"]["playbacks"] == restored["metrics"]["captions"] == 0
            assert (await asyncio.to_thread(window.routing_presence)) == "offline"
            data["restored"] = restored
            data["http"] = methods
            (out / "pet-results.json").write_text(json.dumps(data, ensure_ascii=False, indent=2))
            print("Pet native checks passed", data["opened_seconds"], "seconds", methods)
        finally:
            server.close()
            for client in tuple(clients):
                client.close()
            await server.wait_closed()
    finally:
        for client in clients:
            client.close()
        if (await state())["opened"]:
            await call("close")
        await wait_for(lambda s:not s.get("opened"))
        if (window.directory / "host.log").exists():
            shutil.copyfile(window.directory / "host.log", out / "host.log")


if __name__=="__main__":
    os.umask(0o077)
    output = Path(sys.argv[2]).resolve()
    output.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory() as folder:
        os.environ.update(settings(Path(folder),Path(sys.argv[1]).resolve()))
        asyncio.run(exercise_window(Path(folder), output))
