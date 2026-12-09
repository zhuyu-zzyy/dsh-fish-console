"""Supervise the original AppKit/Live2D window independently of the backend process."""

import argparse
import asyncio
import base64
from contextlib import suppress
from datetime import UTC, datetime
import fcntl
import json
import os
from pathlib import Path
import tempfile
from urllib.parse import urlparse

import httpx
from app.core.desktop_assets import AVATAR, BACKEND
from app.schemas.desktop import Appearance
from app.stores.pet_window import device_key, private_directory, window_url
from build_pet import native_binary


class DesktopHost:
    def __init__(self, directory, url):
        self.directory = directory
        self.url = url
        self.prefix = '/v1/preview-desktop' if directory.name == 'emotion-preview' else '/v1/desktop'
        self.options = Appearance()
        self.cache = directory / "appearance.json"
        if self.cache.is_file():
            with suppress(ValueError, OSError):
                self.options = Appearance.model_validate_json(self.cache.read_bytes())
        self.visible = True
        self.connected = False
        self.ready = asyncio.Event()
        self.exit = asyncio.Event()
        self.generation = self.revision = 0
        self.stream = None
        self.audio = {}
        self.view = {}
        self.geometry = {}
        self.expression_metrics = {}
        self.metrics = {
            "captions": 0,
            "last_run": None,
            "last_length": 0,
            "playbacks": 0,
            "mouth_samples": 0,
            "playing": False,
        }
        self.last = 0
        self.edit_lock = asyncio.Lock()

    async def send(self, kind, **payload):
        if self.native.returncode is not None:
            return
        self.native.stdin.write(
            (
                json.dumps(dict(kind=kind, generation=self.generation, **payload))
                + "\n"
            ).encode()
        )
        await self.native.stdin.drain()

    async def bind(self, packet=None):
        self.generation += 1
        self.last = 0
        for task in list(self.audio.values()):
            task.cancel()
        self.metrics["playing"] = False
        self.connected = packet is not None
        if packet:
            self.revision = packet["revision"]
            self.options = Appearance.model_validate(
                {k: packet["options"][k] for k in Appearance.model_fields}
            )
            if (
                not self.cache.exists()
                or self.cache.read_text() != self.options.model_dump_json()
            ):
                temporary = self.cache.with_suffix(".tmp")
                temporary.write_text(self.options.model_dump_json())
                os.replace(temporary, self.cache)
        opt = self.options
        await self.send(
            "bind",
            preferences=opt.model_dump(),
            name=packet["name"] if packet else "小肥鱼",
            rotation={"swing": opt.swing, "eat_rice": opt.eat_rice},
            desktopByDefault=opt.auto_open,
            voice=opt.voice and self.connected,
            offline=not self.connected,
            initialPosition=packet.get("initial_position") if packet else None,
        )

    async def follow(self):
        while self.visible and not self.exit.is_set():
            try:
                async with self.client.stream("GET", self.prefix + "/live") as feed:
                    feed.raise_for_status()
                    async for line in feed.aiter_lines():
                        data = json.loads(line)
                        if data["kind"] == "bind":
                            await self.bind(data)
                        elif self.connected and data["kind"] == "expression":
                            await self.send("expression", **{k:v for k,v in data.items() if k!="kind"})
                        elif (
                            self.connected
                            and data["kind"] == "activity"
                            and data["id"] > self.last
                        ):
                            self.last = data["id"]
                            if (
                                datetime.now(UTC) - datetime.fromisoformat(data["at"])
                            ).total_seconds() <= 5:
                                await self.send(
                                    "activity",
                                    **{k: v for k, v in data.items() if k != "kind"},
                                )
            except (httpx.HTTPError, ValueError, KeyError, OSError):
                pass
            if self.connected:
                await self.bind()
            await asyncio.sleep(1)

    async def speech(self, req, text, generation):
        # The selected reply stays on this Mac. Text travels through stdin, never argv or a log.
        proc = None
        try:
            with tempfile.TemporaryDirectory(dir=self.directory) as tmp:
                wav = Path(tmp) / "speech.wav"
                try:
                    proc = await asyncio.create_subprocess_exec(
                        "/usr/bin/say",
                        "-v",
                        "Tingting",
                        "--file-format=WAVE",
                        "--data-format=LEI16@22050",
                        "-o",
                        str(wav),
                        "-f",
                        "-",
                        stdin=asyncio.subprocess.PIPE,
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                    )
                    # Preserve the original local voice's plain-text semantics.
                    plain_text = text.replace("[[", "［［")
                    await asyncio.wait_for(proc.communicate(plain_text.encode()), 20)
                finally:
                    if proc and proc.returncode is None:
                        with suppress(ProcessLookupError):
                            proc.kill()
                        await proc.wait()
                if proc.returncode or not 44 < wav.stat().st_size <= 6_000_000:
                    raise ValueError("local synthesis")
                if generation == self.generation and self.visible and self.connected:
                    await self.send(
                        "speechResult",
                        id=req,
                        audio=base64.b64encode(wav.read_bytes()).decode("ascii"),
                    )
        except (OSError, ValueError, TimeoutError):
            if generation == self.generation:
                await self.send("speechResult", id=req, error="本机语音暂不可用")
        finally:
            self.audio.pop(req, None)

    async def edit(self, msg):
        kind = msg["kind"]
        changes = (
            msg.get("change", {})
            if kind == "appearanceChange"
            else (
                msg["value"] if kind == "setRotation" else {"auto_open": msg["value"]}
            )
        )
        error = None
        async with self.edit_lock:
            try:
                if not self.connected or msg["generation"] != self.generation:
                    raise ValueError()
                updated = Appearance.model_validate(
                    {**self.options.model_dump(), **changes}
                )
                res = await self.client.put(
                    self.prefix + "/appearance",
                    json={
                        "revision": self.revision,
                        "appearance": updated.model_dump(),
                    },
                )
                res.raise_for_status()
                self.options = updated
                self.revision = res.json()["revision"]
            except (httpx.HTTPError, ValueError, KeyError):
                error = "外观未保存，请重新连接后重试"
            if kind == "setRotation":
                await self.send(
                    "rotationSaved",
                    id=msg["id"],
                    value={
                        "swing": self.options.swing,
                        "eat_rice": self.options.eat_rice,
                    },
                    error=error,
                )
            elif kind == "setDefault":
                await self.send(
                    "defaultMode", value=self.options.auto_open, error=error
                )
            elif error:
                await self.send("notice", text=error)

    async def read_native(self):
        while line := await self.native.stdout.readline():
            msg = json.loads(line)
            kind = msg.get("kind")
            if kind == "ready":
                self.ready.set()
                await self.bind()
                if self.visible:
                    self.stream = asyncio.create_task(self.follow())
                else:
                    await self.send("hide")
            elif kind == "error":
                break
            elif kind == "geometry":
                self.geometry = {
                    k: msg[k]
                    for k in (
                        "window",
                        "screens",
                        "x",
                        "y",
                        "w",
                        "h",
                        "docked",
                        "visible",
                    )
                }
            elif kind == "hide":
                await self.visibility(False)
            elif msg.get("generation") != self.generation:
                continue
            elif kind == "expressionMetrics":
                self.expression_metrics = msg["metrics"]
            elif kind == "view":
                self.view = {
                    k: msg["view"][k]
                    for k in ("scale", "mode", "scene", "expression", "state", "voice")
                }
            elif kind in {"setRotation", "setDefault", "appearanceChange"}:
                await self.edit(msg)
            elif kind == "captioned":
                self.metrics.update(
                    captions=self.metrics["captions"] + 1,
                    last_run=msg["run"],
                    last_length=msg["length"],
                )
            elif kind == "playback":
                self.metrics["playing"] = msg["playing"]
                self.metrics["playbacks"] += int(msg["playing"])
            elif kind == "mouth":
                self.metrics["mouth_samples"] += 1
            elif (
                kind == "speech"
                and self.connected
                and self.visible
                and self.options.voice
                and 0 < len(msg["text"]) <= 512
            ):
                req = msg["id"]
                if req not in self.audio:
                    self.audio[req] = asyncio.create_task(
                        self.speech(req, msg["text"], self.generation)
                    )
            elif kind == "cancelSpeech" and msg["id"] in self.audio:
                self.audio[msg["id"]].cancel()
        self.exit.set()

    async def visibility(self, visible):
        if self.visible == visible:
            return
        self.visible = visible
        if self.stream:
            self.stream.cancel()
            with suppress(asyncio.CancelledError):
                await self.stream
            self.stream = None
        if self.ready.is_set():
            await self.bind()
            if visible:
                self.stream = asyncio.create_task(self.follow())
        await self.send("front" if visible else "hide")

    async def control(self, reader, writer):
        try:
            op = (await asyncio.wait_for(reader.readline(), 1)).decode().strip()
            if op in {"open", "recall"}:
                await self.visibility(True)
                await self.send("recall" if op == "recall" else "front")
            elif op == "hide":
                await self.visibility(False)
            elif op == "close":
                self.exit.set()
            elif op == "stopSpeech":
                await self.send("control", name="stopSpeech", id="stop")
            elif op == "studioSnapshot" and self.directory.name != 'desktop' and self.visible and self.connected:
                await self.send("studioSnapshot")
            elif op != "status":
                return
            await self.send("geometry")
            await self.send("expressionMetrics")
            result = dict(
                opened=not self.exit.is_set(),
                ready=self.ready.is_set(),
                visible=self.visible,
                connected=self.connected,
                pid=self.native.pid,
                geometry=self.geometry,
                view=self.view,
                metrics=self.metrics,
                expression=self.expression_metrics,
            )
            writer.write((json.dumps(result) + "\n").encode())
            await writer.drain()
        except (OSError, TimeoutError, UnicodeError):
            pass
        finally:
            writer.close()
            with suppress(OSError):
                await writer.wait_closed()

    async def run(self):
        binary = await asyncio.to_thread(native_binary, self.directory)
        env = {
            k: os.environ[k]
            for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "USER")
            if k in os.environ
        }
        self.native = await asyncio.create_subprocess_exec(
            str(binary),
            str(AVATAR),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env=dict(env, FISH_PET_GEOMETRY=str(self.directory / "geometry.plist")),
        )
        sock = self.directory / "window.sock"
        sock.unlink(missing_ok=True)
        try:
            async with httpx.AsyncClient(
                base_url=self.url,
                trust_env=False,
                follow_redirects=False,
                timeout=httpx.Timeout(4),
                headers={"Authorization": "Bearer " + device_key(self.directory)},
            ) as self.client:
                async with await asyncio.start_unix_server(
                    self.control, path=str(sock), limit=100
                ) as server:
                    reader = asyncio.create_task(self.read_native())
                    stop = asyncio.create_task(self.exit.wait())
                    done, _ = await asyncio.wait(
                        [reader, stop], return_when=asyncio.FIRST_COMPLETED
                    )
                    if reader in done:
                        reader.result()
                    stop.cancel()
                    if self.stream:
                        self.stream.cancel()
                    for task in list(self.audio.values()):
                        task.cancel()
                    reader.cancel()
                    await asyncio.gather(
                        reader,
                        stop,
                        *([self.stream] if self.stream else []),
                        *self.audio.values(),
                        return_exceptions=True,
                    )
        finally:
            sock.unlink(missing_ok=True)
            self.native.stdin.close()
            try:
                await asyncio.wait_for(self.native.wait(), 3)
            except TimeoutError:
                self.native.kill()
                await self.native.wait()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--url", required=True)
    args = parser.parse_args()
    if args.url != window_url(args.directory):
        parser.error("requires local backend")
    os.umask(0o077)
    private_directory(args.directory)
    with (args.directory / "host.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        asyncio.run(DesktopHost(args.directory, args.url).run())


if __name__ == "__main__":
    main()
