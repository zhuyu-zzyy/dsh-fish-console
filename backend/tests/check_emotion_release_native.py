"""Start the release factory, native WebKit window and synthetic QQ ingress in one disposable installation."""
import argparse
from contextlib import contextmanager
from datetime import datetime, UTC
import json
import os
from pathlib import Path
import plistlib
import socket
import subprocess
import sys
from threading import Thread
from time import monotonic, sleep

import httpx
import uvicorn
from alembic import command
from alembic.config import Config
from app.api.qq_events import message
from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.db import connect
from app.crud import runtime
from app.models.emotion import EmotionState
from app.models.emotion_dialogue import EmotionPin
from app.schemas.emotion import Expression
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.desktop import Desktop
from app.service.replies import ReplyService
from app.service.emotion_events import EmotionEvents
from app.stores.pet_window import PetWindow, device_key
from app.utils.clock import now
from restore_drill import pg_url
from smoke_agent import empty_cluster
from test_desktop import select_room
from test_emotion_dialogue import consent
from test_emotions_postgres import home
from test_identity import bind, qq
from test_qq import frame,platform
from test_runtime import Sequence,answer
import start_emotion_dev


def await_value(call, predicate, seconds=24):
    deadline=monotonic()+seconds
    while monotonic()<deadline:
        value=call()
        if predicate(value):
            return value
        sleep(.11)
    raise TimeoutError("Native acceptance condition did not become true")


@contextmanager
def native(directory, base):
    device_key(directory,create=True)
    (directory/"geometry.plist").write_bytes(plistlib.dumps({"DSHFishPetAnchor":"{160, 52}","DSHFishPetScale":50}))
    proc=subprocess.Popen([sys.executable,"-B","-c",
        "import asyncio,sys;from pathlib import Path;from desktop_pet import DesktopHost;"
        "asyncio.run(DesktopHost(Path(sys.argv[1]),sys.argv[2]).run())",str(directory),base],
        cwd=ROOT,stdout=subprocess.DEVNULL,env={**os.environ,"PYTHONPATH":".:scripts"})
    pet=PetWindow(directory)
    try:
        await_value(pet.status,lambda v:v.get("connected") and v.get("ready"),45)
        yield pet.status
    finally:
        if pet.status().get("opened"):
            pet.request("close")
        try:
            proc.wait(8)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait(8)


def check(gateway_dir, out):
    start_emotion_dev.DIRECTORY=gateway_dir
    gateway=start_emotion_dev.development_model()
    if not hasattr(gateway,"infer"):
        raise RuntimeError("Expected the already authorized synthetic gateway")
    report={"real_qq_deliveries":0,"synthetic_only":True,"native_scene_samples":{}}
    with empty_cluster() as w, socket.socket() as sock:
        cfg=Settings(pg_url(w,"runtime_smoke"),"i"*34,"r"*34,"",qq_app_id="app",qq_app_secret="test-only",
                     settings_token="s"*34,pet_directory=w/"desktop")
        db,s=connect(cfg.database_url)
        with db.begin() as conn:
            conf=Config(str(ROOT/"alembic.ini"))
            conf.attributes["connection"]=conn
            command.upgrade(conf,"head")
        with s.begin() as tx:
            runtime.save_capabilities(tx,gateway.profile_key,json.loads((out.parent/"capabilities.json").read_text()))
        home(s)
        chat=ChatService(s,"app")
        bind(AgentSettings(s,"app"),chat)
        fake=platform([])
        first=qq(chat,"C2C_MESSAGE_CREATE","seed","owner","公开合成测试")
        worker=ReplyService(s,Sequence(answer()),fake)
        assert worker.step() and worker.step()
        desk=Desktop(s,"app",PetWindow(cfg.pet_directory))
        select_room(desk,source="owner_qq",scale=50,voice=False)
        app=create_app(cfg,model=gateway,start_worker=False)
        sock.bind(("127.0.0.1",0))
        base="http://127.0.0.1:"+str(sock.getsockname()[1])
        server=uvicorn.Server(uvicorn.Config(app,log_level="error",access_log=False))
        thread=Thread(target=lambda:server.run(sockets=[sock]),daemon=True)
        thread.start()
        def ready():
            try: return httpx.get(base+"/health",trust_env=False).is_success
            except httpx.HTTPError: return False
        try:
            await_value(ready,bool)
            with httpx.Client(base_url=base,trust_env=False,headers={"Authorization":"Bearer "+cfg.settings_token}) as api:
                prefix="/v1/settings/emotions/preview-pet"
                def req(verb,path,body=None):
                    return api.request(verb,prefix+path,json=body).raise_for_status().json()
                with native(w/"emotion-preview",base) as status:
                    assert req("GET","")["synthetic_only"]
                    lease=None
                    def act(**payload):
                        nonlocal lease
                        row=req("POST","/preview",{**payload,"lease":lease})
                        lease=row.get("lease")
                        return row
                    for scene in ("main","swing","eat_rice","sleep"):
                        req("PUT","/appearance",{"revision":req("GET","")["revision"],"scene":scene,"voice":False,"reduced":False})
                        act(action="pose",expression="shy",intensity=.88)
                        ready=await_value(status,lambda v:(v.get("expression",{}).get("frame") or {}).get("scene")==scene)
                        a=ready["expression"]["frames"]
                        tick=monotonic()
                        sleep(1.3)
                        end=status()
                        fps=(end["expression"]["frames"]-a)/(monotonic()-tick)
                        assert fps>0 and not end["view"]["voice"]
                        report["native_scene_samples"][scene]={"presentation_frames_per_second":round(fps,1),
                           "native_rss_kib":int(subprocess.check_output(["ps","-p",str(end["pid"]),"-o","rss="],text=True))}
                    act(action="stop")
                worker=ReplyService(s,gateway,fake)
                worker.runtime.emotions=EmotionEvents(s)
                consent(worker.runtime.emotions,"run-"+str(first.run_id),derive=True,persist=True,expression=True,pet=True)
                with native(w/"desktop",base) as status:
                    run_start=monotonic()
                    raw=frame("C2C_MESSAGE_CREATE","public-praise","public-praise-ref",
                              content="小鱼，你做得真好！",sender="owner")["d"]
                    raw["timestamp"]=now().isoformat()
                    with s.begin() as tx:
                        r=chat.receive_qq(tx,message("C2C_MESSAGE_CREATE",raw,"app",None))
                    assert worker.step() and worker.step()
                    assert chat.run(r.run_id).status=="qq_accepted"   # MockTransport only
                    view=await_value(status,lambda v:v.get("metrics",{}).get("last_run")==r.run_id
                                     and (v.get("expression",{}).get("frame") or {}).get("reaction")=="shy")
                    with s() as tx:
                        pin=tx.get_one(EmotionPin,r.run_id)
                        assert pin.snapshot["immediate"]=="shy" and pin.appraisal["kind"]=="praise"
                        assert tx.query(EmotionState).count()==1
                    assert view["metrics"]["captions"]==1 and view["metrics"]["playbacks"]==0
                    report["public_praise"]={"model":gateway.model,"elapsed_ms":round((monotonic()-run_start)*1000),
                        "face":view["expression"]["frame"]["reaction"],"snapshot_mood":pin.snapshot["mood"],
                        "caption_count":1,"playbacks":0,"window_scale":view["view"].get("scale"),
                        "transport":"in-process mocked QQ receipt"}
                    consent(worker.runtime.emotions,"run-"+str(first.run_id),derive=False,persist=False,expression=False,pet=False)
                    await_value(status,lambda v:not v.get("expression",{}).get("enabled"))
                    report["grant_revoked_returns_to_idle"]=True
            report["checked_utc"]=datetime.now(UTC).isoformat()
            out.write_text(json.dumps(report,indent=2))
            print(json.dumps(report))
        finally:
            server.should_exit=True
            thread.join(10)
            fake.close()
            db.dispose()


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("isolated_gateway_directory", type=Path)
    parser.add_argument("output", type=Path)
    args=parser.parse_args()
    check(args.isolated_gateway_directory.resolve(),args.output.resolve())
