"""Supervise the original AppKit/Live2D window independently of the backend process."""

import argparse
import asyncio
import base64
from contextlib import suppress
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import secrets
import tempfile
from time import monotonic

import httpx
from app.core.desktop_assets import AVATAR
from app.schemas.desktop import Appearance, DesktopMessage
from app.stores.companion_presence import display_available
from app.stores.pet_window import (
    control_mac, control_socket, device_key, mac_profile, mac_socket, private_directory, window_url,
)


def native_binary(directory):
    if mac_profile():
        path = Path(os.environ.get("FISH_MAC_NATIVE", ""))
        if not path.is_absolute() or path.is_symlink() or not path.is_file() or not os.access(path, os.X_OK):
            raise ValueError("应用缺少已编译的桌宠组件")
        return path
    # Source checkouts only. The installed app contains no compiler or build script.
    from build_pet import native_binary as build
    return build(directory)


APP_ACTIONS = {"center", "role", "memory", "active", "pet", "dnd", "mute", "quit", "close", "hide"}


class DesktopHost:
    def __init__(self, directory, url):
        self.directory = directory
        self.url = url
        self.prefix = '/v1/preview-desktop' if directory.name in {'emotion-preview', 'rc1-preview'} else '/v1/desktop'
        self.mac = mac_profile()
        self.qa = self.mac and os.environ.get("FISH_QA") == "1"
        self.local_only = self.mac and os.environ.get("FISH_MAC_LOCAL_ONLY") == "1"
        self.options = Appearance(scale=50, auto_open=True) if self.mac else Appearance()
        self.cache = directory / "appearance.json"
        if self.cache.is_file() and not self.cache.is_symlink():
            with suppress(ValueError, OSError):
                self.options = Appearance.model_validate_json(self.cache.read_bytes())
        self.visible = True
        self.connected = False
        self.ready = asyncio.Event()
        self.bound = asyncio.Event()
        self.exit = asyncio.Event()
        self.generation = self.revision = 0
        self.stream = None
        self.presence_probes = {}
        self.audio = {}
        self.view = {}
        self.geometry = {}
        self.expression_metrics = {}
        self.caption_targets = {}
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
        self.owner_generation = None
        self.question = self.offered_question = None
        self.input_intent = None
        self.chat_scope = self.uncertain_input = None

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
        self.caption_targets.clear()
        self.input_intent = self.question = self.offered_question = None
        self.owner_generation = packet.get("owner_generation") if packet and packet.get("chat_enabled") else None
        if packet:
            scope = packet.get("chat_scope") if self.owner_generation is not None else None
            if self.chat_scope != scope:
                self.uncertain_input = None
            self.chat_scope = scope
        self.last = 0
        for task in list(self.audio.values()):
            task.cancel()
        self.metrics["playing"] = False
        self.connected = packet is not None
        if not self.connected:
            self.bound.clear()
        if packet:
            self.revision = packet["revision"]
            self.options = Appearance.model_validate(
                {k: packet["options"][k] for k in Appearance.model_fields}
            )
            appearance = self.options.model_dump_json().encode()
            if not self.cache.is_file() or self.cache.is_symlink() or self.cache.read_bytes() != appearance:
                with tempfile.NamedTemporaryFile(dir=self.directory, delete=False) as temporary:
                    temporary.write(appearance)
                os.replace(temporary.name, self.cache)
        opt = self.options
        await self.send(
            "bind",
            preferences=opt.model_dump(),
            name=packet["name"] if packet else "小肥鱼",
            rotation={"swing": opt.swing, "eat_rice": opt.eat_rice},
            desktopByDefault=opt.auto_open,
            voice=opt.voice and self.connected,
            offline=not self.connected,
            localOnly=self.local_only,
            chatEnabled=self.owner_generation is not None,
            chatIdentity=self.chat_scope if self.connected else None,
            initialPosition=packet.get("initial_position") if packet else None,
        )
        if self.connected:
            self.bound.set()

    async def follow(self):
        delay = .35
        while self.visible and not self.exit.is_set():
            try:
                async with self.client.stream("GET", self.prefix + "/live") as feed:
                    feed.raise_for_status()
                    async for line in feed.aiter_lines():
                        data = json.loads(line)
                        if data["kind"] == "bind":
                            await self.bind(data)
                            delay = .35
                        elif self.connected and data["kind"] == "expression":
                            await self.send("expression", **{k:v for k,v in data.items() if k!="kind"})
                        elif (
                            self.connected
                            and data["kind"] == "activity"
                            and data["id"] > self.last
                        ):
                            self.last = data["id"]
                            if data.get("proactive") and not display_available():
                                continue
                            if (
                                datetime.now(UTC) - datetime.fromisoformat(data["at"])
                            ).total_seconds() <= 5:
                                if data.get("message_id") and data.get("selected"):
                                    self.caption_targets[data["run"]] = data["message_id"]
                                    if len(self.caption_targets) > 32:
                                        del self.caption_targets[next(iter(self.caption_targets))]
                                if data.get("question_id") and data.get("selected"):
                                    self.offered_question = (data["run"], data["question_id"])
                                await self.send(
                                    "activity",
                                    **{k: v for k, v in data.items() if k != "kind"},
                                )
            except (httpx.HTTPError, ValueError, KeyError, OSError):
                pass
            if self.connected:
                await self.bind()
            await asyncio.sleep(delay)
            delay = min(delay * 2, 5)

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

    async def topics(self):
        generation = self.generation
        if self.owner_generation is None or not self.connected:
            return
        try:
            response = await self.client.get(self.prefix + "/topics")
            response.raise_for_status()
            view = response.json()
        except (httpx.HTTPError, ValueError):
            view = {}
        if generation == self.generation:
            await self.send("desktopTopics", enabled=view.get("enabled", False), topics=view.get("topics", []),
                            scope=view.get("scope"), revision=view.get("revision"))

    async def submit_input(self, msg):
        generation = self.generation
        key = msg.get("request_id")
        try:
            if self.local_only or not self.connected or not self.visible or self.owner_generation is None:
                raise ValueError()
            entry = DesktopMessage(request_id=key, owner_generation=self.owner_generation, text=msg.get("text"),
                                   reply_message_id=msg.get("reply_message_id"), topic_grant=msg.get("topic_grant"))
            digest = entry.intent()
            if (entry.reply_message_id is not None and entry.reply_message_id != self.question
                    and self.uncertain_input != digest):
                raise ValueError()
            self.input_intent = (digest, monotonic() + 5)
            self.uncertain_input = digest
            response = await self.client.post(self.prefix + "/messages", json=entry.model_dump())
            response.raise_for_status()
            error = None
        except httpx.HTTPStatusError as exc:
            error = "问候或身份已变化。可取消引用，另起话题。" if exc.response.status_code == 409 else "本机消息未获准，请重新打开对话。"
        except httpx.HTTPError:
            error = "未确认是否收到。再点发送会核对同一条消息。"
        except (ValueError, TypeError):
            error = "本次对话已失效，请重新打开。"
        finally:
            self.input_intent = None
        if generation == self.generation:
            await self.send("desktopSent", request_id=key, error=error)
            if error is None:
                self.uncertain_input = None

    async def next_message(self):
        return await self.native.stdout.readline()

    async def read_native(self):
        while line := await self.next_message():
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
                if self.mac and self.prefix == "/v1/desktop":
                    await self.notify_application("hide")
            elif msg.get("generation") != self.generation:
                continue
            elif kind == "appAction" and self.mac and self.prefix == "/v1/desktop":
                await self.notify_application(msg.get("action"))
            elif kind == "presenceSample":
                future = self.presence_probes.get(msg.get("request"))
                if future and not future.done() and type(msg.get("chat_open")) is bool:
                    future.set_result("chat_open" if msg["chat_open"] else "interactive")
            elif kind == "expressionMetrics":
                self.expression_metrics = msg["metrics"]
            elif kind == "view":
                self.view = {
                    k: msg["view"][k]
                    for k in ("scale", "mode", "scene", "expression", "state", "voice")
                }
            elif kind in {"setRotation", "setDefault", "appearanceChange"}:
                await self.edit(msg)
            elif kind == "topicList":
                await self.topics()
            elif kind == "captioned":
                message_id = self.caption_targets.pop(msg["run"], None)
                if message_id and self.owner_generation is not None:
                    try:
                        await self.client.post(self.prefix + "/captions", json={
                            "run_id":msg["run"], "message_id":message_id, "owner_generation":self.owner_generation})
                    except httpx.HTTPError:
                        pass
                if self.offered_question and self.offered_question[0] == msg["run"]:
                    self.question = self.offered_question[1]
                    self.offered_question = None
                self.metrics.update(
                    captions=self.metrics["captions"] + 1,
                    last_run=msg["run"],
                    last_length=msg["length"],
                )
            elif kind == "desktopMessage":
                await self.submit_input(msg)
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

    async def notify_application(self, action):
        # Never pass arbitrary text, URLs, or data from a WebView to the app.
        if not isinstance(action, str) or action not in APP_ACTIONS:
            return
        try:
            endpoint = mac_socket("FISH_MAC_ACTIONS")
            reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(str(endpoint), limit=40), 1)
            try:
                challenge = await asyncio.wait_for(reader.readline(), 1)
                if len(challenge) != 33:
                    raise ValueError()
                message = (action + "\n").encode("ascii")
                writer.write(control_mac(device_key(self.directory), challenge, message) + b" " + message)
                await asyncio.wait_for(writer.drain(), 1)
            finally:
                writer.close()
                await writer.wait_closed()
        except (OSError, TimeoutError, ValueError):
            await self.send("notice", text="控制中心暂不可用，请从菜单栏重试")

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
            challenge = secrets.token_hex(16).encode() + b"\n"
            if self.mac:
                key = device_key(self.directory)
                if len(key) < 32:
                    return
                writer.write(challenge)
                await writer.drain()
            data = await asyncio.wait_for(reader.readline(), 1)
            if self.mac:
                auth, _, data = data.partition(b" ")
                if not secrets.compare_digest(auth, control_mac(key, challenge, data)):
                    return
            op = data.decode().strip()

            async def reply(result):
                payload = (json.dumps(result) + "\n").encode()
                if self.mac:
                    payload = control_mac(key, challenge, b"result " + payload) + b" " + payload
                writer.write(payload)
                await writer.drain()

            if op == "presence":
                state = "unknown" if self.visible and not self.connected else "offline"
                if self.visible and self.connected and self.owner_generation is not None and not self.local_only:
                    request = secrets.token_hex(8)
                    future = asyncio.get_running_loop().create_future()
                    self.presence_probes[request] = future
                    generation = self.generation
                    try:
                        await self.send("presenceProbe", request=request)
                        state = await asyncio.wait_for(future, 0.65)
                        if generation != self.generation or not self.connected or not self.visible:
                            state = "unknown"
                    except TimeoutError:
                        state = "unknown"
                    finally:
                        self.presence_probes.pop(request, None)
                await reply({"desktop": state})
                return
            if op.startswith("verifyChat "):
                intent = self.input_intent
                confirmed = bool(self.connected and self.visible and intent and monotonic() < intent[1]
                                 and op[11:] == intent[0])
                if confirmed:
                    self.input_intent = None
                await reply({"confirmed": confirmed})
                return
            if op in {"open", "recall"}:
                await self.visibility(True)
                await self.send("recall" if op == "recall" else "front")
            elif op == "hide":
                await self.visibility(False)
            elif op == "close":
                if self.mac:
                    await self.visibility(False)
                self.exit.set()
            elif op == "stopSpeech":
                await self.send("control", name="stopSpeech", id="stop")
            elif op == "studioSnapshot":
                if self.mac:
                    if not self.qa or not self.visible:
                        await reply({"denied":True})
                        return
                elif not self.visible or self.directory.name == "desktop" or not self.connected:
                    return
                await self.send("studioSnapshot")
            elif op in {"chat", "collapse", "settings"} and self.mac:
                if op != "collapse" and not self.visible:
                    await self.visibility(True)
                # A bind clears stale input. Queue the user's open command
                # *after* that transition when waking a hidden renderer.
                if op != "collapse" and not self.bound.is_set():
                    with suppress(TimeoutError):
                        await asyncio.wait_for(self.bound.wait(), .8)
                    if not self.visible:
                        await reply({"opened":True, "visible":False})
                        return
                await self.send("petCommand", name=op)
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
            if self.mac:
                result.update(host_pid=os.getpid(), muted=not self.view.get("voice", False),
                              scale=self.view.get("scale", self.options.scale),
                              scene=self.view.get("scene", self.options.scene), local_only=self.local_only)
            await reply(result)
        except (OSError, TimeoutError, ValueError):
            pass
        finally:
            writer.close()
            with suppress(OSError):
                await writer.wait_closed()

    async def run(self):
        transport = None
        if self.mac:
            if self.url != window_url(self.directory):
                raise ValueError("桌宠端点与当前应用不匹配")
            endpoint = mac_socket("FISH_MAC_BACKEND_SOCKET")
            transport = httpx.AsyncHTTPTransport(uds=str(endpoint), trust_env=False)
            self.watch_app()
        binary = await asyncio.to_thread(native_binary, self.directory)
        env = {
            k: os.environ[k]
            for k in ("HOME", "PATH", "TMPDIR", "LANG", "LC_ALL", "USER")
            if k in os.environ
        }
        if self.mac:
            env["FISH_APP_WINDOW"] = "main" if self.prefix == "/v1/desktop" else "preview"
            env["FISH_QA"] = "1" if self.qa else "0"
        sock = control_socket(self.directory)
        self.native = await asyncio.create_subprocess_exec(
            str(binary),
            str(AVATAR),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env=dict(env, FISH_PET_GEOMETRY=str(self.directory / "geometry.plist")),
        )
        sock.unlink(missing_ok=True)
        try:
            async with httpx.AsyncClient(
                base_url=self.url,
                trust_env=False,
                follow_redirects=False,
                transport=transport,
                timeout=httpx.Timeout(4),
                headers={"Authorization": "Bearer " + device_key(self.directory)},
            ) as self.client:
                async with await asyncio.start_unix_server(
                    self.control, path=str(sock), limit=192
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
            if self.mac:
                asyncio.get_running_loop().remove_reader(self.monitor.fileno())
                self.monitor.close()

    def watch_app(self):
        # EVFILT_PROC watches the original process even if its numeric PID is
        # reused. Only this renderer exits; it never signals an unrelated process.
        import select
        parent = int(os.environ.get("FISH_MAC_PARENT", "0"))
        if parent <= 1 or parent == os.getpid():
            raise ValueError("缺少有效的应用管理进程")
        self.monitor = select.kqueue()
        event = select.kevent(parent, filter=select.KQ_FILTER_PROC,
                              flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)
        self.monitor.control([event], 0)
        def lost_parent():
            asyncio.get_running_loop().remove_reader(self.monitor.fileno())
            self.exit.set()
        asyncio.get_running_loop().add_reader(self.monitor.fileno(), lost_parent)


def main():
    import fcntl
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
