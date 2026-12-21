"""Exercise the actual local AppKit window and routing IPC, with only synthetic personal data."""
import argparse
import asyncio
from dataclasses import replace
import json
import os
from pathlib import Path
import shutil
import socket
from time import monotonic

from alembic import command
import uvicorn
from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.db import connect
from app.core.desktop_assets import AVATAR
from app.models.chat import ReplyRun
from app.schemas.companionship import CompanionOptions
from app.service.desktop import Desktop
from app.stores.companion_presence import local_sample
from app.stores.pet_window import PetWindow, device_key, private_directory
import desktop_pet
from check_companion_topics_restore import migrate
from check_desktop_chat_native import DRIVER, NativeHost, wait
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_emotion_dev import development_model
from test_companion_routing import idle_candidate,worker
from test_companion_scheduler import fixture,opts
from test_desktop import select_room
from test_runtime import Sequence,answer


class CountGateway:
    def __init__(self,model):
        self.model=model
        self.generations=self.estimates=0
    def __getattr__(self,name):return getattr(self.model,name)
    def estimate(self,messages):
        self.estimates+=1
        return self.model.estimate(messages)
    def infer(self,messages,*args,**kwargs):
        assert all(key not in json.dumps(messages,ensure_ascii=False) for key in
                   ("presenceProbe","smart_qq","CGSSession","desktop_chat_open","computer_idle"))
        self.generations+=1
        return self.model.infer(messages,*args,**kwargs)


async def exercise(work,gateway_dir):
    directory=work/"companion4"
    private_directory(directory)
    device_key(directory,create=True)
    cfg=Settings(pg_url(work,"runtime_smoke"),"i"*32,"a"*32,"",qq_app_id="app",pet_directory=directory)
    engine,sessions=connect(cfg.database_url)
    migrate(engine,command.upgrade,"head")
    s,sent=fixture(sessions);idle_candidate(s)
    window=s.window=s.routing.window=PetWindow(directory)
    s.routing.sample=local_sample
    select_room(Desktop(sessions,"app",window),scale=50,voice=False)
    model=CountGateway(development_model(gateway_dir) if gateway_dir else Sequence(replace(answer(),text="你好呀。")))
    runner=worker(s,model)
    app=create_app(cfg,model=Sequence(),start_worker=False)
    assets=work/"qa-avatar";shutil.copytree(AVATAR,assets)
    with (assets/"desktop/pet.js").open("a") as js:js.write("\n"+DRIVER)
    desktop_pet.AVATAR=assets
    appearance=CompanionOptions(mac_activity=True,recent_minutes=60)
    async def sample():return await asyncio.to_thread(local_sample,window,appearance)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1",0))
        host=NativeHost(directory,"http://127.0.0.1:"+str(listener.getsockname()[1]))
        web=uvicorn.Server(uvicorn.Config(app,access_log=False,log_level="error",timeout_graceful_shutdown=2))
        server=asyncio.create_task(web.serve(sockets=[listener]))
        await wait(lambda:web.started,"isolated service")
        pet=asyncio.create_task(host.run())
        try:
            await wait(lambda:host.connected and host.owner_generation is not None,"native bind",30)
            initial=await host.drive("state")
            assert initial["muted"] and initial["scale"]==50 and initial["enabled"] and not initial["open"]
            first=await sample()
            assert first[0]=="awake" and first[2]=="interactive",first
            assert (await host.drive("open"))["open"] and (await sample())[2]=="chat_open"
            await asyncio.to_thread(s.tick)
            assert s.state()["tasks"][0]["error"]=="desktop_chat_open"
            assert not await asyncio.to_thread(runner.step) and not (model.generations or model.estimates)
            assert not (await host.drive("escape"))["open"] and (await sample())[2]=="interactive"
            # A new verified owner event creates a distinct idle opportunity. Extend only the QA
            # recent-activity window; no synthetic key/mouse event is injected into macOS.
            idle_candidate(s)
            opts(s,enabled=True,idle=True,target="smart",smart_qq=False,mac_activity=True,recent_minutes=60,idle_minutes=5)
            observed=await sample()
            assert observed==("awake","recent","interactive"),observed
            await asyncio.to_thread(s.tick)
            job=s.state()["current_task"]
            assert job["target"]=="pet" and job["state"]=="reasoning"
            started=monotonic()
            assert await asyncio.to_thread(runner.step) and await asyncio.to_thread(runner.step)
            await asyncio.to_thread(s.tick)
            await wait(lambda:host.metrics["last_run"]==job["run_id"],"local proactive caption",20)
            await asyncio.to_thread(s.tick)
            result=s.state()["current_task"]
            assert result["delivery_status"]=="captioned" and result["interaction_status"]=="waiting"
            assert model.generations==1 and host.metrics["playbacks"]==0 and not sent
            with sessions() as db:
                run=db.get_one(ReplyRun,job["run_id"])
                used=(run.usage or {}).get("total_tokens")
            return {"actual_native_window":True,"sampled_mac":list(first),"composer_open":"chat_open",
                    "composer_closed":"interactive","blocked_generation_calls":0,"blocked_estimator_calls":0,
                    "allowed_generation_calls":model.generations,"allowed_estimator_calls":model.estimates,
                    "actual_gateway":bool(gateway_dir),"model":run.model,"gateway_tokens":used,
                    "generation_to_ack_ms":round((monotonic()-started)*1000),"chosen":result["target"],
                    "received":result["delivery_status"],"waiting":True,"scale":50,"playbacks":0,
                    "qq_listener":False,"qq_transport_calls":len(sent)}
        finally:
            host.exit.set()
            try:await asyncio.wait_for(pet,10)
            finally:
                web.should_exit=True;await server
                model.close();s.qq.close();engine.dispose()


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway-dir",type=Path)
    args=parser.parse_args()
    os.umask(0o077)
    with empty_cluster() as work:report=asyncio.run(exercise(work,args.gateway_dir))
    name="native-kimi.json" if args.gateway_dir else "native-routing.json"
    (ROOT/".runtime/acceptance/companion4"/name).write_text(json.dumps(report,indent=2)+"\n")

