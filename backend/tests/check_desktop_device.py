"""Exercise the real independent supervisor, synthetic QQ transport, browser and local audio."""

import contextlib, json, os, secrets, signal, socket, subprocess, sys, time
from pathlib import Path
from dataclasses import replace
import httpx, uvicorn
from alembic import command
from alembic.config import Config
from app.core.config import ROOT, Settings

sys.path[:0] = [
    str(ROOT / "scripts"),
    str(ROOT / "tests"),
    str(ROOT / ".runtime/browser-qa"),
]

from app.bootstrap import create_app
from app.core.db import connect
from app.schemas.desktop import PetEdit, PetOptions
from app.service.desktop import Desktop
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.replies import ReplyService
from app.stores.pet_window import PetWindow, device_key, private_directory
from test_identity import bind, qq
from test_qq import platform
from test_runtime import Sequence, addition, answer
from smoke_agent import empty_cluster
from restore_drill import pg_url
from desktop_isolation import barrier as guarded

here = Path(os.environ["FISH_DESKTOP_QA_OUTPUT"]).resolve()
here.mkdir(mode=0o700, parents=True, exist_ok=True)


def wait(check, label, n=12):
    end = time.monotonic() + n
    while time.monotonic() < end:
        result = check()
        if result:
            return result
        time.sleep(0.12)
    raise RuntimeError(label)


def fixture_server():
    s = Settings(
        os.environ["TEST_PG"],
        "i" * 32,
        "a" * 32,
        "",
        qq_app_id="app",
        settings_token="s" * 32,
        pet_directory=Path(os.environ["TEST_DEVICE"]),
    )
    uvicorn.run(
        create_app(s, model=Sequence(), start_worker=False),
        host="127.0.0.1",
        port=int(os.environ["TEST_PORT"]),
        access_log=False,
        timeout_graceful_shutdown=2,
        log_level="critical",
    )


def main():
    os.umask(0o077)
    with empty_cluster() as work:
        dev = work / "pet"
        private_directory(dev)
        device_key(dev, True)
        with socket.socket() as s:
            s.bind(("127.0.0.1", int(os.environ.get("FISH_QA_PORT", "0"))))
            port = s.getsockname()[1]
        url = "http://127.0.0.1:" + str(port)
        pg = pg_url(work, "runtime_smoke")
        env = {
            k: os.environ[k]
            for k in ["HOME", "USER", "PATH", "TMPDIR", "LANG"]
            if k in os.environ
        }
        env.update(
            TEST_PG=pg,
            TEST_DEVICE=str(dev),
            TEST_PORT=str(port),
            FISH_DESKTOP_QA_OUTPUT=str(here),
        )
        denied = f'(version 1)(allow default)(deny file-read* file-write* (subpath "{Path.home()}/.dsh") (subpath "/Applications/DeepSeek Harness.app"))(deny network-outbound (remote ip))(allow network-outbound (remote ip "localhost:{port}"))'
        guard = guarded(denied)
        engine, db = connect(pg)
        cfg = Config(str(ROOT / "alembic.ini"))
        with engine.begin() as c:
            cfg.attributes["connection"] = c
            command.upgrade(cfg, "head")
        chat = ChatService(db)
        roles = AgentSettings(db, "app")
        bind(roles, chat)
        window = PetWindow(dev)
        desktop = Desktop(db, "app", window)
        desktop.save(
            PetEdit(
                revision=1,
                options=PetOptions(
                    source="owner_qq",
                    voice=True,
                    scale=83,
                    scene="swing",
                    expression="happy",
                    other_status=True,
                ),
            )
        )

        def start_server():
            p = subprocess.Popen(
                [*guard, sys.executable, "-B", __file__, "serve"], env=env
            )

            def ready():
                try:
                    return (
                        httpx.get(url + "/health", trust_env=False).status_code == 200
                    )
                except httpx.HTTPError:
                    return False

            wait(ready, "isolated server")
            return p

        def spawn():
            return subprocess.Popen(
                [
                    *guard,
                    sys.executable,
                    "-B",
                    str(ROOT / "scripts/desktop_pet.py"),
                    "--url",
                    url,
                    "--directory",
                    str(dev),
                ],
                env=env,
            )

        mock_sends = []

        def delivery(name, mid, who, text="仅用于虚构测试的输入", model_text=""):
            r = qq(chat, name, mid, who, text)
            api = platform(mock_sends)
            final = answer()
            if model_text:
                final = replace(final, text=model_text)
            try:
                worker = ReplyService(db, Sequence(answer(addition()), final), api)
                assert worker.step() and worker.step()
            finally:
                api.close()
            return r.run_id

        def state():
            return window.status()

        def connected():
            v = state()
            return v if v.get("connected") and v.get("view", {}).get("voice") else False

        def metric(name):
            return state().get("metrics", {}).get(name)

        def stop(p):
            p.terminate()
            p.wait(8)

        server = start_server()
        host = spawn()
        stats = {}
        try:
            start = wait(connected, "local window failed", 30)
            pid = start["pid"]
            duplicate = spawn()
            assert duplicate.wait(8) == 0
            assert window.action("open")["pid"] == window.action("open")["pid"] == pid
            owner = delivery(
                "C2C_MESSAGE_CREATE",
                "device-owner",
                "owner",
                model_text="这是本地声音测试。" * 15,
            )
            wait(lambda: metric("last_run") == owner, "missing caption")
            wait(
                lambda: metric("playing") and metric("mouth_samples") > 0,
                "local voice or mouth was silent",
                20,
            )
            window.action("stopSpeech")
            wait(lambda: not metric("playing"), "speech interrupt")
            time.sleep(0.4)
            stats["interrupt"] = True
            counts = (metric("captions"), metric("playbacks"))
            delivery("C2C_MESSAGE_CREATE", "device-visitor", "other")
            delivery("GROUP_AT_MESSAGE_CREATE", "device-group", "owner")
            time.sleep(0.7)
            assert counts == (metric("captions"), metric("playbacks"))
            window.action("hide")
            wait(lambda: not state()["connected"], "hide")
            delivery("C2C_MESSAGE_CREATE", "device-hidden", "owner")
            window.action("open")
            wait(connected, "return")
            time.sleep(0.55)
            assert counts == (metric("captions"), metric("playbacks"))
            stop(server)
            wait(lambda: not state()["connected"], "offline")
            delivery("C2C_MESSAGE_CREATE", "device-offline", "owner")
            server = start_server()
            wait(connected, "reconnect")
            time.sleep(0.55)
            assert counts == (metric("captions"), metric("playbacks"))
            sample = delivery("C2C_MESSAGE_CREATE", "device-online", "owner")
            wait(lambda: metric("last_run") == sample, "fresh reply after reconnect")
            window.action("stopSpeech")
            stats.update(
                single_instance=True,
                unselected_no_caption_no_speech=True,
                hidden_no_replay=True,
                reconnect_no_replay=True,
                last_caption_run=sample,
                window_pid=pid,
                offline_survived=True,
                real_appkit=True,
                mouth_from_audio=True,
            )
            if "skip-browser" not in sys.argv:
                browser(url, stats)
            window.action("close")
            host.wait(8)
            assert not state()["opened"]
            r = delivery("C2C_MESSAGE_CREATE", "device-closed", "owner")
            assert chat.run(r).status == "qq_accepted"
            host = spawn()
            restored = wait(connected, "restart")
            assert restored["pid"] != pid
            wait(lambda: state()["view"].get("scene") == "swing", "restart scene")
            final = state()
            assert (
                final["view"]["scale"],
                final["view"]["expression"],
                final["metrics"]["captions"],
            ) == (83, "happy", 0), final
            stats.update(restart_preserved=True, closed_backend_active=True)
            (here / "device.json").write_text(json.dumps(stats, indent=2))
            print(json.dumps(stats), flush=True)
        finally:
            if host.poll() is None:
                with contextlib.suppress(Exception):
                    window.request("close")
                try:
                    host.wait(4)
                except subprocess.TimeoutExpired:
                    stop(host)
            if server.poll() is None:
                stop(server)
            engine.dispose()


def browser(url, stats):
    from playwright.sync_api import sync_playwright

    out = here
    out.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        b = pw.chromium.launch(
            executable_path="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            headless=True,
            args=[
                "--disable-background-networking",
                "--disable-sync",
                "--no-first-run",
            ],
        )
        page = b.new_page(viewport={"width": 1050, "height": 840})
        errs = []
        page.on("pageerror", lambda e: errs.append(str(e)))
        page.route(
            "**/*",
            lambda r: (
                r.continue_() if r.request.url.startswith(url + "/") else r.abort()
            ),
        )
        page.goto(url + "/settings")
        page.locator("#key").fill("s" * 32)
        page.locator("#unlock button").click()
        page.get_by_role("button", name="桌宠", exact=True).click()
        page.locator("#petScale").wait_for()
        assert page.locator("#petScale").input_value() == "83"
        page.screenshot(path=str(out / "console-desktop.png"), full_page=True)
        page.get_by_role("button", name="角色与身份", exact=True).click()
        page.locator("#roleMeta").wait_for()
        page.locator("#self_name").fill("虚构草稿")
        page.get_by_role("button", name="陪伴工作区", exact=True).click()
        page.locator("#homeName").wait_for()
        page.get_by_role("button", name="DSH 工具", exact=True).click()
        assert page.locator("#dshCheck").is_disabled()
        page.get_by_role("button",name="角色与身份",exact=True).click()
        assert page.locator("#self_name").input_value()=="虚构草稿"
        stats["draft_survives_tab_switch"]=True
        page.set_viewport_size({"width": 380, "height": 780})
        page.emulate_media(color_scheme="dark")
        page.get_by_role("button", name="桌宠", exact=True).click()
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        page.goto(url + "/admin?channel=qq")
        page.locator("#key").fill("a" * 32)
        page.locator("#login button").click()
        page.locator("#panel").wait_for()
        page.set_viewport_size({"width": 1090, "height": 900})
        page.locator("#rooms button").first.click()
        page.locator("#timeline button.status").last.click()
        page.get_by_text("Agent 运行", exact=True).wait_for()
        page.locator("#detail").screenshot(path=str(out / "console-monitor.png"))
        assert not errs, errs
        b.close()
        stats["console_test"] = True


if __name__ == "__main__":
    fixture_server() if sys.argv[1:] == ["serve"] else main()
