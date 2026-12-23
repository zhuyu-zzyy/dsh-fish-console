"""Checks for the packaged pet profile. No database, gateway or QQ traffic."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
from unittest import TestCase
from unittest.mock import patch
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2] / "backend"
sys.path[:0] = [str(ROOT), str(ROOT / "scripts")]
from app.stores.pet_window import PetWindow, control_mac, control_socket, device_key, window_url
from desktop_pet import DesktopHost, native_binary


def settings(work, binary):
    return dict(FISH_MAC_DESKTOP=str(work / "desktop"), FISH_MAC_PORT="20210",
                FISH_MAC_PARENT=str(os.getpid()), FISH_MAC_SOCKET_DIR=str(work),
                FISH_MAC_BACKEND_SOCKET=str(work / "backend.sock"),
                FISH_MAC_ACTIONS=str(work / "app.sock"), FISH_MAC_NATIVE=str(binary),
                FISH_MAC_LOCAL_ONLY="1",FISH_QA="1")


class PetControls(TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.tmp = Path(temp.name)
        env = patch.dict(os.environ, settings(self.tmp, self.tmp / "nonexistent"))
        env.start()
        self.addCleanup(env.stop)
        self.main = self.tmp / "desktop"
        self.preview = self.tmp / "emotion-preview"
        self.key = device_key(self.main, create=True)

    def test_mac_profile_never_uses_legacy_addresses(self):
        self.assertEqual(window_url(self.main), "http://127.0.0.1:20210")
        self.assertEqual(window_url(self.main), window_url(self.preview))
        self.assertNotEqual(control_socket(self.main), control_socket(self.preview))
        self.assertNotEqual(self.key, device_key(self.preview, create=True))
        for path in (self.tmp / "other", ROOT / ".runtime" / "rc1", ROOT / ".runtime" / "desktop"):
            with self.assertRaises(ValueError):
                window_url(path)
        for port in ("-1", "65536", "80", "18764", "18801", "x"):
            with patch.dict(os.environ, FISH_MAC_PORT=port), self.assertRaises(ValueError):
                window_url(self.main)

    def test_old_offline_cache_and_repeated_binds(self):
        async def exercise(scene):
            cache = self.main / "appearance.json"
            old = dict(scene=scene, expression="content", scale=57, reduced=True, auto_open=True,
                       voice=False, swing=99, eat_rice=81, rotation={"swing": 22})
            cache.write_text(json.dumps(old))
            host = DesktopHost(self.main, window_url(self.main))
            output = []
            async def report(kind, **packet):
                output.append((kind, packet))
            host.send = report
            await host.bind()
            self.assertEqual(json.loads(cache.read_bytes()), old)
            for _ in range(2):
                await host.bind(dict(options=old, revision=3, name="QA"))
            expected = dict(scene="main", expression="auto", scale=57, reduced=True, auto_open=True, voice=False)
            self.assertEqual(json.loads(cache.read_bytes()), expected)
            self.assertEqual([kind for kind, _ in output], ["bind"] * 3)
            for _, packet in output:
                self.assertEqual(packet["preferences"], expected)
                self.assertFalse(packet["voice"])
        for scene in ("swing", "eat_rice"):
            asyncio.run(exercise(scene))

    def test_no_compiler_fallback_or_tcp_fallback(self):
        with self.assertRaises(ValueError):
            native_binary(self.main)
        with patch.dict(os.environ, FISH_MAC_BACKEND_SOCKET=""), self.assertRaises(ValueError):
            asyncio.run(DesktopHost(self.main, window_url(self.main)).run())

    def test_local_mode_is_muted_and_does_not_send(self):
        host = DesktopHost(self.main, window_url(self.main))
        self.assertTrue(host.local_only)
        self.assertEqual(host.options.scale, 50)
        self.assertFalse(host.options.voice)
        host.connected = True
        host.owner_generation = 0
        errors = []
        async def report(name, **values):
            errors.append((name, values.get("error")))
        host.send = report
        asyncio.run(host.submit_input(dict(text="synthetic", request_id="a" * 32)))
        self.assertEqual(errors[0][0], "desktopSent")
        self.assertTrue(errors[0][1])
        self.assertIsNone(host.input_intent)

    def test_unauthorised_controls_and_replays_are_ignored(self):
        async def exercise():
            host = DesktopHost(self.main, window_url(self.main))
            host.native = SimpleNamespace(pid=os.getpid())
            async def ignore(*args, **kw):
                pass
            host.send = ignore
            async with await asyncio.start_unix_server(host.control, path=str(control_socket(self.main))):
                async def attempt(challenge=None, key=None):
                    reader, writer = await asyncio.open_unix_connection(str(control_socket(self.main)))
                    fresh = await reader.readline()
                    command = b"close\n"
                    writer.write(control_mac(key or self.key, challenge or fresh, command) + b" " + command)
                    await writer.drain()
                    answer = await reader.readline()
                    writer.close()
                    await writer.wait_closed()
                    return fresh, answer
                old, bad = await attempt(key="n"*32)
                self.assertFalse(bad)
                self.assertFalse((await attempt(old))[1])
                self.assertFalse(host.exit.is_set())
                live, answer = await attempt()
                sig, _, payload = answer.partition(b" ")
                self.assertEqual(sig, control_mac(self.key, live, b"result " + payload))
                self.assertFalse(json.loads(payload)["opened"])
                self.assertTrue(host.exit.is_set())
        asyncio.run(exercise())

    def test_actions_are_allowlisted_and_signed(self):
        async def exercise():
            host = DesktopHost(self.main, window_url(self.main))
            messages = []
            async def action(r, w):
                challenge = secrets.token_hex(16).encode() + b"\n"
                w.write(challenge)
                await w.drain()
                sig, _, data = (await r.readline()).partition(b" ")
                messages.append((sig == control_mac(self.key, challenge, data),data))
                w.close()
            async with await asyncio.start_unix_server(action, path=str(self.tmp/"app.sock")):
                await host.notify_application("center\nquit")
                await host.notify_application("center")
                await asyncio.sleep(.02)
            self.assertEqual(messages, [(True, b"center\n")])
        asyncio.run(exercise())

    def test_capture_requires_fresh_qa_profile_and_visible_window(self):
        async def exercise(marker, visible):
            with patch.dict(os.environ, FISH_QA=marker):
                host=DesktopHost(self.main,window_url(self.main))
            host.visible=visible
            host.native=SimpleNamespace(pid=os.getpid())
            events=[]
            async def observe(kind,**kw):
                events.append(kind)
            host.send=observe
            window=PetWindow(self.main)
            async with await asyncio.start_unix_server(host.control,path=str(control_socket(self.main))):
                answer=await asyncio.to_thread(window.request,"studioSnapshot")
                self.assertEqual("studioSnapshot" in events,marker=="1" and visible)
                self.assertEqual(bool(answer.get("denied")),marker!="1" or not visible)
        for marker, visible in (("0",True),("",True),("1",False),("1",True)):
            with self.subTest(marker=marker,visible=visible):
                asyncio.run(exercise(marker,visible))


if __name__ == "__main__":
    import unittest
    unittest.main()
