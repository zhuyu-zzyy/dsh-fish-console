"""End-to-end test of installed pet/core components. Never edits or instruments the app.

python3 tests/macos/test_pet_bundle.py "/path/to/小肥鱼.app" "/private/evidence"
The outer runner resolves bundle paths only. The inner process uses the package's
Python, dependencies, PostgreSQL cluster, backend, renderer, JS and original art.
Mock transports replace the remote ends of both Kimi and QQ. No IP listener.
"""
import argparse
import asyncio
from contextlib import suppress
from hashlib import sha256
import json
import os
from pathlib import Path
import plistlib
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
from time import monotonic


def run_bundle(app, output, voice):
    contents = app.resolve() / "Contents"
    runtime = contents / "Resources/Runtime"
    backend = contents / "Resources/Core/backend"
    python, native = runtime / "bin/python3", contents / "Helpers/FishPet"
    for file in (native, python, runtime / "bin/postgres", backend / "scripts/desktop_pet.py"):
        assert file.is_file() and file.resolve().is_relative_to(contents), file
    version = plistlib.loads((contents / "Info.plist").read_bytes())["FishRelease"]
    output = output.resolve()
    assert not output.is_relative_to(contents)
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="fish-test-pet-") as tmp:
        env = {key:os.environ[key] for key in ("HOME","USER","TMPDIR","LANG") if key in os.environ}
        env.update(PATH="/usr/bin:/usr/sbin:/bin:/sbin", PYTHONNOUSERSITE="1",
                   PYTHONPATH=str(backend), FISH_NODE=str(runtime / "bin/node"),
                   FISH_PGBIN=str(runtime / "bin"), FISH_APP_VERSION=version,
                   FISH_HOME=str(Path(tmp)/"全新 用户"), FISH_LOGS=str(Path(tmp)/"logs"),
                   FISH_MAC_NATIVE=str(native), FISH_QA="1")
        command = [str(python),"-Bs",str(Path(__file__).resolve()),str(app.resolve()),str(output),"--inner"]
        if voice:
            command.append("--voice")
        subprocess.run(command, env=env, cwd=tmp, check=True)


def prepare_profile(app):
    import httpx
    from app.core.config import ROOT
    from macapp.profile import Profile
    p = Profile()
    assert p.qa and p.root.parent.name.startswith("fish-test-pet-")
    assert p.root.parent.parent.resolve() == Path("/private/tmp") and not p.options_file.exists()
    if app:
        contents = app.resolve() / "Contents"
        assert ROOT == contents / "Resources/Core/backend"
        assert all(Path(path).resolve().is_relative_to(contents)
                   for path in (p.pgbin, sys.executable, httpx.__file__, os.environ["FISH_MAC_NATIVE"]))
    p.initialize()
    os.environ.update(FISH_QA="1",FISH_MAC_DESKTOP=str(p.desktop), FISH_MAC_PORT="55293",
                      FISH_MAC_SOCKET_DIR=str(p.sockets), FISH_MAC_PARENT=str(os.getpid()),
                      FISH_MAC_BACKEND_SOCKET=str(p.sockets/"api.sock"),
                      FISH_MAC_ACTIONS=str(p.sockets/"actions.sock"), FISH_MAC_LOCAL_ONLY="0")
    (p.desktop/"geometry.plist").write_bytes(plistlib.dumps({"VisualTestWindow":1}))
    return p


class Synthetic:
    """Local wire-format responses only. Count every attempt to reach an IP peer."""
    def __init__(self):
        self.lines = "合成桌宠字幕，已送达。"
        self.model = self.estimates = self.qq = self.blocked = 0

    def restrict(self, event, args):
        if event == "socket.connect" and args[0].family != socket.AF_UNIX:
            self.blocked += 1
            raise PermissionError("non-local network attempt in isolated test")

    def infer(self, request):
        import httpx
        assert request.url.host == "offline.invalid"
        body = json.loads(request.content)
        assert body["model"] == "kimi-k3"
        if request.url.path.endswith("/estimate-token-count"):
            self.estimates += 1
            return httpx.Response(200,json={"data":{"total_tokens":310}})
        assert request.url.path == "/v1/chat/completions"
        self.model += 1
        frame = {"model":"kimi-k3", "choices":[{"finish_reason":"stop",
                 ("delta" if body["stream"] else "message"):{"content":self.lines}}]}
        if body["stream"]:
            return httpx.Response(200,text="data: " + json.dumps(frame) + "\n\ndata: [DONE]\n\n")
        return httpx.Response(200,json=frame)

    def accept(self, request):
        import httpx
        assert request.url.host == "api.bot.qq.com"
        if request.url.path == "/app/getAppAccessToken":
            return httpx.Response(200,json={"access_token":"synthetic", "expires_in":7200})
        assert request.url.path.endswith("/messages")
        self.qq += 1
        return httpx.Response(200,headers={"x-tps-trace-id":f"sample-{self.qq}"},
                              json={"id":f"out-{self.qq}", "ext_info":{"ref_idx":f"index-{self.qq}"}})


async def until(probe, label, timeout=10):
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        value = await asyncio.to_thread(probe)
        if value:
            return value
        await asyncio.sleep(.1)
    raise AssertionError(label)


async def check(root, url, output, voice, packaged, mocks):
    import httpx
    import uvicorn
    from sqlalchemy import func, select
    from app.api.qq_events import message
    from app.bootstrap import create_app
    from app.core.config import Settings
    from app.models.runtime import RuntimeEvent
    from app.schemas.desktop import DesktopMessage, PetEdit, PetOptions, TopicSharingEdit
    from app.schemas.identity import Revision
    from app.service.agent_settings import AgentSettings
    from app.service.owner_topics import TopicSettings
    from app.service.replies import ReplyService
    from app.stores.kimi import Kimi
    from app.stores.pet_window import device_key
    from app.stores.qq import QQClient
    from app.utils.clock import now
    from macapp.service import attach

    keys = root.keys()
    cfg = Settings(url,keys["ingest"],keys["read"],"",qq_app_id="synthetic-app",settings_token=keys["settings"],
                   pet_directory=root.desktop,dsh_directory=root.root/"tools")
    gateway = Kimi("https://offline.invalid/v1","","kimi-k3",httpx.MockTransport(mocks.infer))
    app = create_app(cfg, model=gateway, start_worker=False)
    guarded = attach(app,cfg,root,{"native":secrets.token_hex(32),"vault":{},"gateway":gateway},None)
    qq = QQClient(cfg.qq_app_id, "synthetic", httpx.MockTransport(mocks.accept))
    sessions = app.state.database_sessions
    desk = app.state.desktop_service
    chat, window = desk.chat, desk.window
    agent = AgentSettings(sessions, cfg.qq_app_id)
    shares = TopicSettings(sessions, cfg.qq_app_id)
    worker = ReplyService(sessions, gateway, qq)
    data = dict(packaged=packaged, app=root.version, build=app.state.build,
                native_sha256=sha256(Path(os.environ["FISH_MAC_NATIVE"]).read_bytes()).hexdigest(),
                real_gateway=False, real_qq=False, qq_listener=False)

    def receive(key, words="合成输入", who="owner", group=False):
        d = {"id":key, "author":{"id":who, ("member_openid" if group else "user_openid"):who},
             "timestamp":now().isoformat(), "message_scene":{"ext":["msg_idx="+key]}, "content":words}
        if group:
            d["group_openid"] = "sample-group"
        m = message("GROUP_AT_MESSAGE_CREATE" if group else "C2C_MESSAGE_CREATE",d,cfg.qq_app_id,None)
        with sessions.begin() as tx:
            return chat.receive_qq(tx,m)

    def generate(*args, **kw):
        row = receive(*args, **kw)
        assert worker.step() and worker.step()
        assert chat.run(row.run_id).status == "qq_accepted"
        return row

    def edit(**change):
        state = desk.state()
        desk.save(PetEdit(revision=state["revision"], options=PetOptions(**(state["options"] | change))))

    def grant(enabled):
        state = shares.read()
        assert state["enabled"] != enabled
        result = shares.save(TopicSharingEdit(conversation=state["conversation"], scope=state["scope"],
                                             revision=state["revision"], enabled=enabled))
        assert result["enabled"] == enabled

    def ack(rid):
        with sessions() as db:
            return db.scalar(select(func.count()).select_from(RuntimeEvent).filter_by(run_id=rid,kind="desktop.captioned"))

    def metric(label):
        return window.status().get("metrics",{}).get(label)

    async def action(name):
        return await asyncio.to_thread(window.action,name)

    async def capture(name):
        source = root.desktop/"preview.png"
        source.unlink(missing_ok=True)
        # Wait for the asynchronous topic menu and the WKWebView resize pass.
        await asyncio.sleep(.35)
        await action("studioSnapshot")
        await until(source.is_file,"missing WebView evidence")
        assert source.stat().st_size > 4000
        shutil.copyfile(source,output/(name+".png"))

    async def serve():
        listen = socket.socket(socket.AF_UNIX)
        path = Path(os.environ["FISH_MAC_BACKEND_SOCKET"])
        path.unlink(missing_ok=True)
        listen.bind(str(path))
        listen.listen()
        server = uvicorn.Server(uvicorn.Config(guarded, proxy_headers=False, server_header=False, ws="none",
                              access_log=False, log_level="critical", timeout_graceful_shutdown=1))
        task = asyncio.create_task(server.serve(sockets=[listen]))
        await until(lambda:server.started,"UDS service failed")
        return server,task

    async def shutdown(server, task):
        server.should_exit = True
        await asyncio.wait_for(task,6)

    def ready():
        status = window.status()
        return status if status["opened"] and status["connected"] and status.get("view") else None

    current = None
    try:
        ticket = agent.pairing(Revision(revision=agent.state()["agent"]["revision"]))
        assert receive("bind",ticket["command"]).status == "skipped" and agent.state()["owner_bound"]
        edit(source="owner_qq",other_status=False)
        assert desk.state()["options"]["scale"]==50 and not desk.state()["options"]["voice"]
        grant(True)
        started = monotonic()
        offline = await action("open")
        assert offline["ready"] and not offline["connected"] and offline["muted"]
        data["pet_seconds"] = round(monotonic()-started,3)
        current = await serve()
        original = await until(ready,"device bind")
        data["schema"] = app.state.schema_revision
        assert original["pid"] == offline["pid"] and original["muted"]
        assert (await action("open"))["pid"] == original["pid"]
        # A holder of the device secret still cannot manufacture a chat turn.
        async with httpx.AsyncClient(transport=httpx.AsyncHTTPTransport(uds=os.environ["FISH_MAC_BACKEND_SOCKET"]),
                                     base_url="http://127.0.0.1:"+os.environ["FISH_MAC_PORT"],trust_env=False) as client:
            headers={"Authorization":"Bearer " + device_key(root.desktop)}
            attempt=DesktopMessage(request_id=secrets.token_hex(16),owner_generation=desk.state()["owner_generation"],text="合成伪造")
            assert (await client.post("/v1/desktop/messages",headers=headers,json=attempt.model_dump())).status_code==403
            assert (await client.get("/v1/desktop/topics")).status_code==401
            assert (await client.get("/v1/desktop/topics", headers={**headers,"Origin":"https://foreign.invalid"})).status_code==403
            data["auth_denials"]=["forged_input","no_key","foreign_origin"]
        assert await asyncio.to_thread(window.routing_presence) == "interactive"
        await action("chat")
        await until(lambda:window.routing_presence()=="chat_open","composer")
        await capture("composer")
        await action("collapse")
        await until(lambda:window.routing_presence()=="interactive","collapse")
        for scene in ("main","swing","eat_rice","sleep"):
            await asyncio.to_thread(edit,scene=scene)
            await until(lambda:window.status().get("scene")==scene,scene)
            await asyncio.sleep(.3)
            await capture(scene)
        await asyncio.to_thread(edit,scene="main",scale=75,expression="happy")
        await until(lambda:window.status().get("scale")==75 and window.status()["view"].get("expression")=="happy","appearance")
        await asyncio.to_thread(edit,scale=50,expression="auto")
        await until(lambda:window.status().get("scale")==50 and window.status().get("scene")=="main","scale reset")
        assert metric("captions") == 0
        row = await asyncio.to_thread(generate, "first", "新建话题 本机合成验收")
        await until(lambda:metric("last_run")==row.run_id and ack(row.run_id)==1,"topic caption receipt")
        await capture("caption")
        assert receive("first","新建话题 本机合成验收").duplicate and not worker.step()
        assert metric("captions")==1 and metric("playbacks")==0 and mocks.qq==1 and mocks.model==1
        data["owner_receipt"] = {"captions":1, "playbacks":0, "replayed":0, "run":row.run_id}
        await asyncio.to_thread(generate,"group",group=True)
        await asyncio.to_thread(generate,"visitor",who="other")
        await asyncio.sleep(.7)
        assert metric("captions")==1 and metric("playbacks")==0
        await action("hide")
        assert await asyncio.to_thread(window.routing_presence)=="offline"
        assert (await action("studioSnapshot"))=={"denied":True}
        await asyncio.to_thread(generate,"hidden")
        await action("chat")
        await until(lambda:window.routing_presence()=="chat_open","open composer while hidden")
        await action("collapse")
        shown = await until(ready,"show")
        assert shown["pid"]==original["pid"]
        await asyncio.sleep(.7)
        assert metric("captions")==1 and metric("playbacks")==0
        data["privacy"]={"visitor_replays":0,"group_replays":0,"hidden_replays":0,"chat_from_hidden":True}
        await shutdown(*current)
        current = None
        await until(lambda:not window.status()["connected"],"disconnect")
        await asyncio.to_thread(generate,"disconnected")
        current = await serve()
        reconnected = await until(ready,"live after service restart")
        assert reconnected["pid"] == original["pid"]
        await asyncio.sleep(.7)
        assert metric("captions")==1 and metric("playbacks")==0
        await asyncio.to_thread(generate,"again")
        await until(lambda:metric("captions")==2,"fresh event")
        assert ack(row.run_id)==1
        data["service_restart"]={"same_pet":True,"replayed":0,"fresh_captions":1}
        if voice:
            await asyncio.to_thread(edit,voice=True)
            await until(lambda:window.status().get("muted") is False,"voice enabled")
            mocks.lines="试音。"
            try:
                await asyncio.to_thread(generate,"voice")
                await until(lambda:metric("mouth_samples") and metric("playbacks")==1,"local speech and lips",20)
                await action("stopSpeech")
                await until(lambda:not metric("playing"),"voice interrupt")
                data["voice"]={"playbacks":metric("playbacks"),"mouth_samples":metric("mouth_samples")}
            finally:
                await asyncio.to_thread(edit,voice=False)
            await until(lambda:window.status().get("muted") is True,"muted again")
        grant(False)
        await action("close")
        assert not window.status()["opened"]
        assert (await action("recall"))["pid"]!=original["pid"]
        reopened=await until(ready,"pet relaunch")
        await asyncio.sleep(.7)
        assert reopened["scale"]==50 and reopened["muted"] and metric("captions")==metric("playbacks")==0
        data["pet_restart"]={"fresh_pid":True,"scale":50,"muted":True,"replayed":0}
        closed=await action("close")
        assert not closed["opened"] and not closed["visible"] and not closed["connected"]
        assert await asyncio.to_thread(window.routing_presence)=="offline"
        # Exercise the same renderer in non-QA mode under our disposable
        # profile. It cannot retain page contents, even on an authenticated IPC.
        previous=root.desktop/"preview.png"
        previous.unlink(missing_ok=True)
        os.environ["FISH_QA"]="0"
        try:
            await action("open")
            await until(ready,"regular-profile renderer")
            await action("chat")
            await until(lambda:window.routing_presence()=="chat_open","regular composer")
            assert (await action("studioSnapshot"))=={"denied":True}
            await asyncio.sleep(.4)
            assert not previous.exists()
        finally:
            await action("close")
            os.environ["FISH_QA"]="1"
        data["capture_denied"]=["hidden","ordinary_app"]
        data.update(mock_model=mocks.model,mock_estimates=mocks.estimates,mock_qq=mocks.qq,
                    blocked_external_attempts=mocks.blocked)
        assert mocks.blocked==0 and mocks.model==mocks.qq==6+int(voice)
    finally:
        with suppress(OSError,ValueError):
            await action("close")
        if current:
            await shutdown(*current)
        qq.close()
        if (root.desktop/"host.log").exists():
            shutil.copyfile(root.desktop/"host.log",output/"host.log")
    return data


def run_isolated(app, output, voice):
    from macapp.database import Cluster,connection,sqlalchemy_url,install_schema
    root = prepare_profile(app)
    mocks = Synthetic()
    sys.addaudithook(mocks.restrict)
    options = connection(root,root.options(),{})
    cluster=Cluster(root,options)
    try:
        cluster.start()
        url = sqlalchemy_url(options)
        assert cluster.owned and install_schema(url,allow_empty=True)
        data = asyncio.run(check(root,url,output,voice,bool(app),mocks))
        (output/"pet-bundle.json").write_text(json.dumps(data,indent=2,ensure_ascii=False)+"\n")
        print(json.dumps(data,ensure_ascii=False))
    finally:
        cluster.stop()
        with suppress(OSError,ValueError):
            (root.sockets/"api.sock").unlink(missing_ok=True)
            root.sockets.rmdir()


if __name__ == "__main__":
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("app",type=Path)
    cli.add_argument("output",type=Path)
    cli.add_argument("--inner",action="store_true",help=argparse.SUPPRESS)
    cli.add_argument("--voice",action="store_true",help="Use isolated local speech for a brief synthetic phrase")
    args=cli.parse_args()
    if args.inner:
        run_isolated(args.app,args.output,args.voice)
    else:
        run_bundle(args.app,args.output,args.voice)
