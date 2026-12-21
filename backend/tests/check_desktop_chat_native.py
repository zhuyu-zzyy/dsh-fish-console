"""Exercise the native WebKit controls, real device handshake and local Agent Runtime on synthetic inputs."""
import argparse
import asyncio
from dataclasses import replace
from datetime import timedelta
import json
import os
from pathlib import Path
import shutil
import socket
from time import monotonic

import httpx
from alembic import command
from alembic.config import Config
from sqlalchemy import select
import uvicorn

from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.db import connect
from app.core.desktop_assets import AVATAR
from app.crud import runtime
from app.models.chat import Message, Outbox, ReplyRun
from app.utils.clock import now
from app.models.emotion import EmotionLog
from app.service.desktop import Desktop
from app.service.replies import ReplyService
from app.stores.pet_window import PetWindow, private_directory, device_key
import desktop_pet
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_emotion_dev import development_model
from test_companion_scheduler import fixture, opts, schedule, due
from test_desktop import select_room
from test_emotion_dialogue import consent, worker
from test_runtime import Sequence, answer


# Only the temporary QA copy of the render page knows this command. No production IPC test hook.
DRIVER = """
const beforeQA = window.fishReceive;
window.fishReceive = m => {
  if (m.kind !== 'qa') { beforeQA(m); return; }
  const report = error => post({kind:'qaResult', op:m.op, error, open:!$('compose').hidden,
    enabled:!$('chat').hidden, linked:!$('desktopTopic').hidden && $('linkQuestion').hidden,
    muted:!voiceOn, scale:$('scale').valueAsNumber, scene:currentScene,
    quoteFits:$('newTopic').getBoundingClientRect().right <= $('compose').getBoundingClientRect().right,
    draftLength: $('words').value.length,
    expressionFrame:appearanceDriver?.status().frame || null,
    choices:[...$('quickReplies').children].map(x=>x.textContent),
    caption:$('detail').textContent, question:$('desktopQuestion').textContent});
  try {
    if (m.op === 'open') {
      const avatar = $('avatar');
      for (const type of ['pointerdown','pointerup'])
        avatar.dispatchEvent(new PointerEvent(type,{pointerId:2, screenX:20, screenY:20, button:0, bubbles:true}));
    }
    if (m.op === 'text') { $('words').value=m.text; $('compose').requestSubmit(); }
    if (m.op === 'submit') $('compose').requestSubmit();
    if (m.op === 'quick') $('quickReplies').children[0].click();
    if (m.op === 'unlink') $('newTopic').click();
    if (m.op === 'link') $('linkQuestion').click();
    if (m.op === 'escape') $('words').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    report(null);
  } catch(e) { report(e.message); }
};
"""


class NativeHost(desktop_pet.DesktopHost):
    async def read_native(self):
        self.reports = asyncio.Queue()
        reader = self.native.stdout
        class Observed:
            async def readline(inner):
                line = await reader.readline()
                if line:
                    record = json.loads(line)
                    if record.get("kind") == "qaResult":
                        self.reports.put_nowait(record)
                return line
        self.native.stdout = Observed()
        await super().read_native()

    async def drive(self, op, **fields):
        await self.send("qa", op=op, **fields)
        result = await asyncio.wait_for(self.reports.get(), 5)
        assert result["op"] == op and not result["error"], result
        return result


async def wait(check, label, timeout=14):
    end = monotonic() + timeout
    while monotonic() < end:
        result = check()
        if result:
            return result
        await asyncio.sleep(.08)
    raise AssertionError(label)


async def exercise(work, output, gateway_dir):
    directory = work / "companion4"
    private_directory(directory)
    device_key(directory, create=True)
    cfg = Settings(pg_url(work,"runtime_smoke"), "i"*32, "a"*32, "", qq_app_id="app",
                   pet_directory=directory, settings_token="s"*32)
    db, sessions = connect(cfg.database_url)
    with db.begin() as connection:
        migration = Config(str(ROOT / "alembic.ini"))
        migration.attributes["connection"] = connection
        command.upgrade(migration, "head")
    scheduler, qq_calls = fixture(sessions)
    opts(scheduler)
    window = PetWindow(directory)
    scheduler.window = window
    select_room(Desktop(sessions, "app", window), scale=50, voice=False)
    model = development_model(gateway_dir) if gateway_dir else Sequence(
        replace(answer(), text="纸船顺利"), replace(answer(), text="你先忙，我在。"))
    engine = worker(sessions, model)
    consent(engine.runtime.emotions, "home", derive=True, persist=True, expression=True, pet=True)
    # Bootstrap's normal routes and projections; worker stepped explicitly. No QQ listener is started.
    app = create_app(cfg, model=Sequence(), start_worker=False)
    assets = work / "qa-avatar"
    shutil.copytree(AVATAR, assets)
    with (assets / "desktop/pet.js").open("a") as js:
        js.write("\n" + DRIVER)
    desktop_pet.AVATAR = assets
    with socket.socket() as listener:
        listener.bind(("127.0.0.1",0))
        base = "http://127.0.0.1:" + str(listener.getsockname()[1])
        host = NativeHost(directory, base)
        web = uvicorn.Server(uvicorn.Config(app, access_log=False, log_level="error", timeout_graceful_shutdown=2))
        service = asyncio.create_task(web.serve(sockets=[listener]))
        await wait(lambda:web.started, "API launch")
        pet = asyncio.create_task(host.run())
        evidence = {"real_gateway":bool(gateway_dir), "qq_listener":False, "turns":[]}
        def new_run(previous=0):
            with sessions() as transaction:
                return transaction.scalar(select(ReplyRun.id).where(ReplyRun.reason=="desktop_chat", ReplyRun.id>previous))
        async def local_reply(rid, expected=None):
            for _ in range(2):
                assert await asyncio.to_thread(engine.step)
            with sessions() as transaction:
                info = runtime.view(transaction, rid)
                run = transaction.get_one(ReplyRun, rid)
                reply = transaction.get_one(Outbox, rid).text
                assert run.status == "local_completed" and reply and (not expected or expected in reply)
                evidence["turns"].append({"run":rid,"state":run.status,"model":run.model,"rounds":info["rounds"],
                    "gateway_tokens":(run.usage or {}).get("total_tokens"),"model_ms":run.elapsed_ms,
                    "reply":reply})
            await wait(lambda:host.metrics["last_run"]==rid, "caption for local run")
        try:
            await wait(lambda:host.connected and host.owner_generation is not None, "native device bind", 30)
            initial = await host.drive("state")
            assert initial["enabled"] and not initial["open"] and initial["muted"] and initial["scale"]==50
            opened = await host.drive("open")
            assert opened["open"] and opened["choices"] == ["还在忙","聊一会儿","晚点再聊"]
            assert not (await host.drive("escape"))["open"]
            assert (await host.drive("open"))["open"]
            # Drop one HTTP acknowledgement *after* the real route committed the message.
            original_post = host.client.post
            receipts = []
            async def lose_first_ack(path, **kwargs):
                reply = await original_post(path, **kwargs)
                if path.endswith("/messages") and reply.status_code == 202:
                    receipts.append(reply.json())
                    if len(receipts) == 1:
                        raise httpx.ReadError("isolated test: acknowledgement interrupted")
                return reply
            host.client.post = lose_first_ack
            await host.drive("text", text="小鱼，你真棒！这是一条合成验收消息，请只回复「纸船顺利」。")
            first = await wait(new_run, "authenticated text submission")
            await wait(lambda:len(receipts) == 1, "first acknowledgement")
            await host.visibility(False)
            await host.visibility(True)
            await wait(lambda:host.connected, "reconnect with unconfirmed input")
            restored = await host.drive("open")
            assert restored["open"] and restored["draftLength"]
            await host.drive("submit")
            await wait(lambda:len(receipts) == 2, "explicit retry")
            assert receipts[0]["message_id"] == receipts[1]["message_id"] and receipts[1]["duplicate"]
            evidence["retry_same_run"] = receipts[0]["run_id"] == receipts[1]["run_id"]
            host.client.post = original_post
            await local_reply(first, "纸船")
            frame = None
            for _ in range(30):
                view = await host.drive("state")
                assert not view["open"]
                frame = view.get("expressionFrame")
                if frame and frame["source"] == "live" and frame["reaction"] != "natural":
                    break
                await asyncio.sleep(.1)
            assert frame and frame["source"] == "live" and frame["reaction"] != "natural" and frame["parameters"]
            evidence["live_face"] = {k:frame[k] for k in ("scene","mood","reaction","source")}
            with sessions() as transaction:
                assert transaction.scalar(select(EmotionLog).limit(1))
            def initiate():
                # Advance past the protected chat interval before testing a distinct idle greeting.
                with sessions.begin() as tx:
                    source = tx.get_one(Message, tx.get_one(ReplyRun, first).trigger_id)
                    source.received_at = now() - timedelta(minutes=3)
                task = schedule(scheduler,"pet")
                due(scheduler, task["id"])
                scheduler.tick()
                submitted = next(t for t in scheduler.state()["tasks"] if t["id"] == task["id"])
                assert submitted["state"] == "reasoning", (submitted["state"], submitted["error"], window.status().get("connected"))
                fixture_reply = ReplyService(sessions, Sequence(replace(answer(),text="桌宠对话试好了，接下来想聊一会儿吗？")))
                assert fixture_reply.step(), "greeting work missing"
                assert fixture_reply.step(), scheduler.chat.run(submitted["run_id"]).error
                scheduler.tick()
                return task["id"]
            key = await asyncio.to_thread(initiate)
            await wait(lambda:host.question, "native caption of scheduled prompt")
            shown = await host.drive("state")
            assert shown["open"] and shown["linked"] and shown["quoteFits"] and "接下来" in shown["question"]
            assert not (await host.drive("unlink"))["linked"]
            assert (await host.drive("link"))["linked"]
            await host.send("studioSnapshot")
            shot = directory / "preview.png"
            await wait(shot.is_file, "window-only screenshot")
            shutil.copy2(shot, output/"desktop-chat.png")
            await asyncio.to_thread(scheduler.tick)
            await host.drive("quick")
            second = await wait(lambda:new_run(first), "authenticated quick reply")
            await local_reply(second)
            result = next(t for t in scheduler.state()["tasks"] if t["id"] == key)
            assert result["message_id"] == host.question and result["state"]=="answered" and result["reply_channel"]=="pet"
            with sessions() as transaction:
                assert transaction.get_one(ReplyRun,second).trigger_id == result["reply_message_id"]
            assert host.metrics["captions"]==3 and host.metrics["playbacks"]==0 and not qq_calls
            before = dict(host.metrics)
            await host.visibility(False)
            await host.visibility(True)
            await wait(lambda:host.connected, "device reconnect")
            await asyncio.sleep(.7)
            assert host.metrics["captions"] == before["captions"] and not host.question
            assert not (await host.drive("state"))["open"]
            evidence.update(appearance={"scale":50,"voice":False}, native_captions=before["captions"],
                playbacks=before["playbacks"], question_id=result["message_id"], reply_id=result["reply_message_id"],
                interaction=result["interaction_status"],delivery=result["delivery_status"],emotion_event=True,
                replayed_captions=host.metrics["captions"]-before["captions"],qq_calls=len(qq_calls))
            (output/"native-chat.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2)+"\n")
        finally:
            host.exit.set()
            try:
                await asyncio.wait_for(pet, 10)
            finally:
                web.should_exit = True
                await service
                model.close()
                scheduler.qq.close()
                db.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--gateway-dir", type=Path, help="Private directory for the already approved Kimi gateway")
    args = parser.parse_args()
    os.umask(0o077)
    args.output.mkdir(parents=True, exist_ok=True)
    with empty_cluster() as work:
        asyncio.run(exercise(work,args.output,args.gateway_dir))
