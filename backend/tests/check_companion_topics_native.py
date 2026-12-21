"""Run two synthetic greetings through AppKit, the real runtime and a local-only QQ transport."""
import argparse
import asyncio
from dataclasses import replace
import json
import os
from pathlib import Path
import secrets
import shutil
import socket

from alembic import command
from alembic.config import Config
from sqlalchemy import select
import uvicorn

from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.db import connect
from app.core.version import build_id
from app.core.desktop_assets import AVATAR
from app.crud import runtime
from app.models.chat import Outbox, ReplyRun
from app.models.companion_topics import TopicTurn
from app.models.runtime import RuntimeEvent
from app.service.desktop import Desktop
from app.service.replies import ReplyService
from app.stores.pet_window import PetWindow, device_key, private_directory
import desktop_pet
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_emotion_dev import development_model
from check_desktop_chat_native import DRIVER, NativeHost, wait
from test_companion_scheduler import schedule, due
from test_companion_topics import setup_topics, change, incoming
from test_desktop import select_room
from test_runtime import Sequence, answer


async def exercise(work, output, origin, gateway):
    directory = work / "rc1"
    private_directory(directory)
    device_key(directory, create=True)
    cfg = Settings(pg_url(work,"runtime_smoke"), "i"*32, "a"*32, "", qq_app_id="app",
                   pet_directory=directory, settings_token="s"*32)
    engine, sessions = connect(cfg.database_url)
    with engine.begin() as conn:
        migration=Config(str(ROOT/"alembic.ini"))
        migration.attributes["connection"]=conn
        command.upgrade(migration,"head")
    s, sharing, transport = setup_topics(sessions)
    window=PetWindow(directory)
    s.window=window
    select_room(Desktop(sessions,"app",window),source="owner_qq",scale=50,voice=False)
    app=create_app(cfg,model=Sequence(),start_worker=False)
    # Only this private QA copy receives UI-driving commands. It still submits through the real device channel.
    assets=work/"qa-avatar"
    shutil.copytree(AVATAR,assets)
    driver=DRIVER.replace("enabled:!$('chat').hidden", """topicIds:[...$('sharedTopic').options].map(o=>o.value),
      menuVisible:!$('sharedTopicLabel').hidden && $('sharedTopic').getBoundingClientRect().width>50,
      enabled:!$('chat').hidden""").replace("if (m.op === 'text')", """
    if (m.op === 'select') {
      $('sharedTopic').value=m.topic;
      if ($('sharedTopic').value!==m.topic) throw Error('topic missing');
      $('sharedTopic').dispatchEvent(new Event('change'));
    }
    if (m.op === 'text')""")
    with (assets/"desktop/pet.js").open("a") as file: file.write("\n"+driver)
    desktop_pet.AVATAR=assets
    codeword="纸鸢"+secrets.token_hex(2).upper()
    model=development_model(gateway) if gateway else Sequence(replace(answer(),text=codeword))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1",0))
        base="http://127.0.0.1:"+str(listener.getsockname()[1])
        host=NativeHost(directory,base)
        server=uvicorn.Server(uvicorn.Config(app,access_log=False,log_level="error",timeout_graceful_shutdown=2))
        running=asyncio.create_task(server.serve(sockets=[listener]))
        await wait(lambda:server.started,"test HTTP")
        native=asyncio.create_task(host.run())
        try:
            await wait(lambda:host.connected and host.owner_generation is not None,"native bind",30)
            state=await host.drive("state")
            assert state["muted"] and state["scale"]==50 and not state["menuVisible"]
            assert not sharing.read()["enabled"]
            change(sharing,True)
            task=schedule(s,origin)
            due(s,task["id"])
            await asyncio.to_thread(s.tick)
            generated=ReplyService(sessions,Sequence(replace(answer(),text="主人，这次问候的通行词是"+codeword+"。")),s.qq)
            assert await asyncio.to_thread(generated.step) and await asyncio.to_thread(generated.step)
            await asyncio.to_thread(s.tick)
            if origin=="pet":
                await wait(lambda:host.question,"actual native greeting caption")
                await asyncio.to_thread(s.tick)
            topic,=sharing.read()["topics"]
            assert topic["task_id"]==task["id"]
            question="请只回复刚才那条问候里的完整通行词，保留字母大小写。"
            if origin=="pet":
                reply=incoming(s,"继续桌宠问候 "+question)
                rid=reply.run_id
            else:
                await host.drive("open")
                for _ in range(50):
                    state=await host.drive("state")
                    if state["menuVisible"] and topic["id"] in state["topicIds"]: break
                    await asyncio.sleep(.1)
                assert state["menuVisible"] and topic["id"] in state["topicIds"]
                await host.drive("select",topic=topic["id"])
                await host.send("studioSnapshot")
                shot=directory/"preview.png"
                await wait(shot.is_file,"window-only capture")
                shutil.copy2(shot,output/"desktop-continue-qq.png")
                await host.drive("text",text=question)
                def linked():
                    with sessions() as db: return db.scalar(select(TopicTurn.run_id).where(TopicTurn.topic_id==topic["id"]))
                rid=await wait(linked,"authenticated topic turn")
            worker=ReplyService(sessions,model,s.qq)
            assert await asyncio.to_thread(worker.step) and await asyncio.to_thread(worker.step)
            await wait(lambda:host.metrics["last_run"]==rid,"native subtitle for the logical reply")
            def ack():
                with sessions() as db: return db.scalar(select(RuntimeEvent.id).filter_by(run_id=rid,kind="desktop.captioned"))
            await wait(ack,"durable subtitle receipt")
            with sessions() as db:
                run=db.get_one(ReplyRun,rid)
                out=db.get_one(Outbox,rid)
                assert codeword in out.text and host.metrics["playbacks"]==0
                info=runtime.view(db,rid)
                assert info["rounds"]==1
                result={"build":build_id(),"greeting_channel":origin,"reply_channel":"qq" if origin=="pet" else "pet",
                        "greeting_message_id":topic["question_id"],"reply_to_greeting_id":run.trigger_id,
                        "assistant_message_id":out.delivered_message_id,"topic_id":topic["id"],
                        "run_id":rid,"model":run.model,"rounds":info["rounds"],"gateway_tokens":(run.usage or {}).get("total_tokens"),
                        "model_ms":run.elapsed_ms,"synthetic_marker":codeword,"actual_answer":out.text,
                        "subtitle_receipt":True,"playbacks":host.metrics["playbacks"],"qq_test_transport_sends":len(transport),
                        "qq_listener":False,"real_gateway":bool(gateway)}
            assert change(sharing,False)["enabled"] is False
            before=host.metrics["captions"]
            await host.visibility(False)
            await host.visibility(True)
            await wait(lambda:host.connected,"native reconnect")
            await asyncio.sleep(.7)
            assert host.metrics["captions"]==before
            return result
        finally:
            host.exit.set()
            try: await asyncio.wait_for(native,10)
            finally:
                server.should_exit=True
                await running
                model.close()
                s.qq.close()
                engine.dispose()


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output",type=Path,required=True)
    parser.add_argument("--gateway-dir",type=Path)
    args=parser.parse_args()
    os.umask(0o077)
    args.output.mkdir(parents=True,exist_ok=True)
    for origin in ("qq","pet"):
        with empty_cluster() as work:
            record=asyncio.run(exercise(work,args.output,origin,args.gateway_dir))
        (args.output/(origin+"-handoff.json")).write_text(json.dumps(record,ensure_ascii=False,indent=2)+"\n")

