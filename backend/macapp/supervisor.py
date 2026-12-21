"""Asynchronous, per-installation supervisor. Its only controlling client is the parent App."""
import asyncio
import collections
from contextlib import suppress
import hmac
import http.client
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import sys
from time import monotonic

from app.stores.pet_window import PetWindow, device_key, control_mac
from .profile import Profile, locked, atomic, read_private
from .database import Cluster, connection


def send(kind, **fields):
    try:
        print(json.dumps(dict(kind=kind, **fields), ensure_ascii=False), flush=True)
    except BrokenPipeError:
        pass


def tcp_listener():
    # Bind before launching *any* backend. Retain ownership across server restarts.
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(64)
    return listener


class Retries:
    def __init__(self):
        self.failures = collections.deque()

    def next(self):
        now = monotonic()
        while self.failures and now - self.failures[0] > 300:
            self.failures.popleft()
        if len(self.failures) >= 3:
            return None
        self.failures.append(now)
        return (1, 3, 10)[len(self.failures) - 1]


class Manager:
    def __init__(self, p, vault):
        self.p = p
        self.vault = {} if p.qa else vault
        self.listener = tcp_listener()
        self.port = self.listener.getsockname()[1]
        self.native = secrets.token_urlsafe(40)
        self.started = monotonic()
        self.backend = self.cluster = self.vault_writer = self.pet_job = self.server_job = None
        self.pulse = {}
        self.quitting = asyncio.Event()
        self.paused = set()
        self.auto_path = p.config / "auto-open.json"
        try:
            pref = read_private(self.auto_path) or read_private(p.desktop / "appearance.json", {})
            self.visible = self.wanted = pref.get("auto_open", True) is True
        except (ValueError, AttributeError, OSError):
            self.visible = self.wanted = False
        self.auto_open = self.wanted
        self.manual_close = not self.wanted
        self.sleeping = self.busy = False
        self.writing = self.initializing = self.pending_vault = None
        self.reload = False
        self.job_id = 0
        self.network = asyncio.Event()
        self.model_enabled = False
        with suppress(ValueError, TypeError, OSError, KeyError):
            from .preferences import bound_vault
            self.model_enabled = bool(bound_vault(p.options(), self.vault).get("kimi_key"))
        self.login = False
        self.notice = ""
        self.flags()
        self.server_retries, self.pet_retries = Retries(), Retries()
        os.environ.update(FISH_MAC_DESKTOP=str(p.desktop), FISH_MAC_PORT=str(self.port),
                          FISH_MAC_SOCKET_DIR=str(p.sockets), FISH_MAC_PARENT=str(os.getpid()),
                          FISH_MAC_BACKEND_SOCKET=str(p.sockets / "api.sock"),
                          FISH_MAC_ACTIONS=str(p.sockets / "actions.sock"),
                          FISH_MAC_LOCAL_ONLY="0" if self.model_enabled else "1")
        self.pet, self.preview = PetWindow(p.desktop), PetWindow(p.root / "emotion-preview")
        self.last_report = None
        self.when_ready = self.when_pet = None
        self.lock = asyncio.Lock()

    def flags(self, notice=None):
        if notice is not None:
            self.notice = notice
        atomic(self.p.runtime / "app-flags.json", {"login": self.login, "notice": self.notice})

    def health(self, change=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        try:
            route = "/_app/change/" + change if change else "/_app/pulse"
            c.request("POST" if change else "GET", route, headers={"X-Fish-Native": self.native})
            resp = c.getresponse()
            if resp.status != 200:
                raise ValueError("未能确认本机服务")
            return json.loads(resp.read(8192))
        finally:
            c.close()

    async def serve_secrets(self, sock):
        reader, writer = await asyncio.open_connection(sock=sock)
        self.vault_writer = writer
        writer.write(json.dumps({"native": self.native, "vault": self.vault}).encode() + b"\n")
        try:
            await writer.drain()
            while line := await reader.readline():
                obj = json.loads(line)
                if obj.get("kind") == "vault" and not self.p.qa and self.pending_vault is None:
                    self.pending_vault = obj["data"]
                    send("vault", data=obj["data"])
                if obj.get("kind") == "apply":
                    self.busy = self.reload = True
                    self.pulse = {}
                    await asyncio.sleep(.55)
                    send("reload")
        finally:
            writer.close()
            if writer is self.vault_writer:
                self.vault_writer = None

    async def start_backend(self):
        from .preferences import bound_vault
        cfg = self.p.options()
        opts = connection(self.p, cfg, bound_vault(cfg, self.vault))
        if self.cluster and (self.cluster.options != opts or self.cluster.proc and self.cluster.proc.poll() is not None):
            await asyncio.to_thread(self.cluster.stop)
            self.cluster = None
        if self.cluster is None:
            cluster = Cluster(self.p, opts)
            self.initializing = asyncio.create_task(asyncio.to_thread(cluster.start))
            try:
                await asyncio.shield(self.initializing)
            except BaseException:
                # Cancelling to_thread does not stop initdb. Join it before closing its guard.
                with suppress(Exception):
                    await self.initializing
                await asyncio.to_thread(cluster.stop)
                raise
            finally:
                self.initializing = None
            self.cluster = cluster
        if self.quitting.is_set() or self.busy:
            return
        parent, worker = socket.socketpair()
        try:
            with self.p.rotate("backend.log").open("ab") as log:
                self.backend = await asyncio.create_subprocess_exec(
                    sys.executable, "-Bs", "-m", "macapp.service", str(worker.fileno()), str(self.listener.fileno()),
                    pass_fds=(worker.fileno(), self.listener.fileno()), stdin=asyncio.subprocess.DEVNULL, stdout=log, stderr=log)
            self.vault_task = asyncio.create_task(self.serve_secrets(parent))
        finally:
            worker.close()
        self.launch_time = monotonic()
        self.pulse = {}
        self.bad = 0

    async def stop_backend(self):
        proc = self.backend
        self.pulse = {}
        if proc and proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), 12)
            except TimeoutError:
                if proc.returncode is None:
                    proc.kill()
                await proc.wait()
        self.backend = None

    async def server_loop(self):
        while not self.quitting.is_set():
            if self.busy or self.sleeping:
                await asyncio.sleep(1)
                continue
            try:
                if not self.backend:
                    await self.start_backend()
                if self.cluster.proc and self.cluster.proc.poll() is not None:
                    raise RuntimeError("postgres_exited")
                if self.backend.returncode is not None:
                    raise RuntimeError("backend_exited")
                try:
                    await asyncio.wait_for(self.network.wait(), .4 if not self.pulse else 3)
                    self.network.clear()
                except TimeoutError:
                    pass
                if not self.backend or self.busy or self.sleeping:
                    continue
                try:
                    info = await asyncio.to_thread(self.health)
                except Exception:
                    self.bad += 1
                    if self.bad < 4:
                        continue
                    raise
                if self.busy or not self.backend or self.backend.returncode is not None:
                    continue
                # A newly selected database may prefer auto-open while the old local cache did not.
                # Never override a hide/close requested during launch.
                if (self.when_ready is None and self.job_id == 0 and info.get("auto_open") is True
                        and not self.auto_open and not self.wanted):
                    self.manual_close = False
                    self.wanted = self.visible = True
                self.save_appearance(info)
                self.pulse, self.bad = info, 0
                if self.when_ready is None:
                    self.when_ready = round(monotonic() - self.started, 3)
                if self.notice.startswith("正在恢复"):
                    self.flags("")
            except Exception as e:
                if self.quitting.is_set():
                    return
                await self.stop_backend()
                wait = self.server_retries.next()
                self.flags("正在恢复本机服务" if wait else "后台暂停重试，请打开诊断信息")
                send("fault", message=self.notice, component="backend", error=type(e).__name__)
                if not wait:
                    return
                await asyncio.sleep(wait)

    def save_appearance(self, info):
        value = info.get("auto_open")
        if type(value) is bool and (value != self.auto_open or not self.auto_path.exists()):
            atomic(self.auto_path, {"auto_open": value})
            self.auto_open = value

    async def act(self, name):
        self.job_id += 1
        if name in {"show", "open", "recall", "chat", "settings"}:
            self.wanted = self.visible = True
            self.manual_close = False
            if self.paused:
                return
        elif name == "hide":
            self.visible = False
        elif name == "close":
            self.manual_close = True
            self.wanted = self.visible = False
        async with self.lock:
            action = "open" if name == "show" else name
            result = await asyncio.to_thread(self.pet.action, action)
            if result.get("ready") and self.when_pet is None:
                self.when_pet = round(monotonic() - self.started, 3)
            return result

    async def pet_loop(self):
        while not self.quitting.is_set():
            try:
                stamp = self.job_id
                info = await asyncio.to_thread(self.pet.status)
                if self.job_id != stamp:
                    continue
                if self.wanted and self.visible and not self.paused and not self.sleeping and not info.get("opened"):
                    if self.when_pet is not None:
                        wait = self.pet_retries.next()
                        if wait is None:
                            self.wanted = False
                            send("fault", message="桌宠多次退出，请从菜单栏找回", component="pet")
                            continue
                        await asyncio.sleep(wait)
                    if self.wanted and self.visible and not self.paused and self.job_id == stamp and not self.quitting.is_set():
                        await self.act("open")
                elif info.get("opened") and not self.paused and not self.manual_close:
                    self.wanted = True
                    self.visible = info.get("visible", False)
            except Exception as e:
                self.wanted = False
                send("fault", message="桌宠未能打开，请查看诊断", component="pet", error=type(e).__name__)
            await asyncio.sleep(2)

    async def report(self):
        while not self.quitting.is_set():
            state = await asyncio.to_thread(self.pet.status)
            info = {**self.pulse, "paused": sorted(self.paused), "retry_stopped": self.server_job.done(),
                    "guard_pid": self.cluster.proc.guard.pid if self.cluster and self.cluster.proc and self.cluster.proc.poll() is None else 0,
                    **{k: state.get(k) for k in (
                "visible", "connected", "ready", "pid", "host_pid", "opened", "scale", "scene", "muted") if k in state},
                "backend_pid": self.backend.pid if self.backend and self.backend.returncode is None else 0,
                "pg_pid": self.cluster.proc.pid if self.cluster and self.cluster.proc and self.cluster.proc.poll() is None else 0,
                "supervisor_pid": os.getpid(), "app_pid": os.getppid(), "version": self.p.version, "port": self.port,
                "online": bool(self.pulse), "notice": self.notice, "pet_s": self.when_pet, "ready_s": self.when_ready}
            if info != self.last_report:
                self.last_report = info
                atomic(self.p.runtime / "status.json", info)
                send("state", **info)
            await asyncio.sleep(.45 if not (self.when_pet and self.when_ready) else 2)

    async def menu(self, reader, writer):
        try:
            challenge = secrets.token_hex(16).encode() + b"\n"
            writer.write(challenge)
            await writer.drain()
            signature, _, body = (await asyncio.wait_for(reader.readline(), 2)).partition(b" ")
            name = body.strip().decode()
            actions = {"center","role","memory","active","pet","dnd","mute","quit","close","hide"}
            if self.p.qa:
                actions.update({"qaLock","qaSleep","qaUnlock","qaWake","qaNetwork","qaRestart","qaShowPet",
                                "qaRetry","qaRecover","qaBackup","qaExport","qaRestore","qaImport","qaUpgrade","qaHide","qaShow","qaMute","qaDnd","qaClose","system","agent","chatPage","qq","emotion","setup"})
            if name in actions and hmac.compare_digest(
                    signature, control_mac(device_key(self.p.desktop), challenge, body)):
                if self.p.qa and name in {"qaBackup","qaExport","qaRestore","qaImport","qaUpgrade"}:
                    cmd = {"action":name[2:].lower()}
                    if name in {"qaRestore","qaImport"}:
                        cmd["path"] = str(self.p.backups / ("verify.fishdb" if name == "qaRestore" else "verify.fishconfig"))
                    await self.command(cmd)
                else:
                    send("action", name=name)
                writer.write(b"ok\n")
                await writer.drain()
        except (ValueError, OSError, TimeoutError):
            pass
        finally:
            writer.close()

    async def command(self, cmd):
        op = cmd.get("action")
        if op == "quit":
            self.quitting.set()
        elif op == "vaultResult" and self.pending_vault is not None:
            if cmd.get("ok") is True:
                self.vault = self.pending_vault
            self.pending_vault = None
            if self.vault_writer:
                self.vault_writer.write(json.dumps({"ok": cmd.get("ok") is True}).encode() + b"\n")
        elif op in ("open","show","recall","hide","close","chat","settings","collapse","stopSpeech"):
            await self.act(op)
        elif op in ("dnd","mute"):
            self.pulse = await asyncio.to_thread(self.health, op)
        elif op in ("lock","sleep"):
            self.paused.add(op)
            self.sleeping = "sleep" in self.paused
            self.job_id += 1
            for window in (self.pet, self.preview):
                with suppress(OSError, ValueError):
                    await asyncio.to_thread(window.request, "hide")
        elif op in ("unlock","wake"):
            self.paused.discard("lock" if op == "unlock" else "sleep")
            self.sleeping = "sleep" in self.paused
            self.network.set()
            if self.wanted and self.visible and not self.paused:
                await self.act("open")
        elif op == "login":
            self.login = cmd.get("enabled") is True
            self.flags()
        elif op == "retry":
            self.server_retries = Retries()
            if self.server_job.done():
                self.flags("正在恢复本机服务")
                self.server_job = asyncio.create_task(self.server_loop())
            self.network.set()
        elif op == "local" and not self.pulse and not self.busy and self.server_job.done():
            self.busy = True
            try:
                try:
                    self.p.reset_connection()
                except (ValueError, OSError):
                    send("notice", message="无法确认当前库。请核对最近的切换记录与配置副本，未切回历史库。")
                    return
                self.reload = True
                send("reload")
            finally:
                self.busy = self.reload
        elif op == "network":
            self.network.set()
        elif op in ("backup","restore","upgrade","export","import"):
            from .recovery import maintenance
            if not self.writing or self.writing.done():
                self.writing = asyncio.create_task(maintenance(self, cmd))
            else:
                send("notice", message="已有维护任务正在运行。")

    async def input_loop(self):
        reader = asyncio.StreamReader()
        protocol = asyncio.StreamReaderProtocol(reader)
        await asyncio.get_running_loop().connect_read_pipe(lambda: protocol, sys.stdin)
        while line := await reader.readline():
            try:
                await self.command(json.loads(line))
            except Exception as e:
                send("fault", message="操作未完成，请核对状态后重试", component="action", error=type(e).__name__)
        self.quitting.set()

    async def run(self):
        endpoint = Path(os.environ["FISH_MAC_ACTIONS"])
        endpoint.unlink(missing_ok=True)
        control = await asyncio.start_unix_server(self.menu, path=str(endpoint), limit=120)
        send("bound", port=self.port, native=self.native)
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, self.quitting.set)
        device_key(self.p.desktop, create=True)
        self.pet_job = asyncio.create_task(self.pet_loop())
        self.server_job = asyncio.create_task(self.server_loop())
        commands = asyncio.create_task(self.input_loop())
        commands.add_done_callback(lambda _: self.quitting.set())
        tasks = [self.pet_job, asyncio.create_task(self.report()), commands]
        try:
            await self.quitting.wait()
        finally:
            control.close()
            if self.writing:
                await asyncio.gather(self.writing, return_exceptions=True)
            self.busy = True
            for job in [*tasks, self.server_job]:
                job.cancel()
            await asyncio.gather(*tasks, self.server_job, return_exceptions=True)
            for window in (self.preview, self.pet):
                with suppress(Exception):
                    await asyncio.to_thread(window.request, "close")
            if self.pulse and not self.reload:
                with suppress(Exception):
                    self.save_appearance(await asyncio.to_thread(self.health))
            await self.stop_backend()
            if self.cluster:
                await asyncio.to_thread(self.cluster.stop)
            self.listener.close()
            endpoint.unlink(missing_ok=True)
            atomic(self.p.runtime / "status.json", {"stopped": True, "version": self.p.version})


def main():
    os.umask(0o077)
    profile = Profile()
    with locked(profile.runtime / "manager.lock"):
        profile.initialize()
        launch = sys.stdin.buffer.raw.readline(32768)
        if not launch:
            return
        init = json.loads(launch)
        if init.get("action") != "start":
            return
        asyncio.run(Manager(profile, init.get("vault", {})).run())


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        import traceback
        print(type(exc).__name__, [(Path(fr.filename).name, fr.lineno) for fr in traceback.extract_tb(exc.__traceback__)], file=sys.stderr)
        sys.exit(1)

