"""Synthetic load, using the installed app's own Python, business services and PostgreSQL.

The controller starts this as a separate interpreter and owns the private cluster.
This script never opens a listener or reads the real App or developer profiles.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import socket
import sys
from time import monotonic


def start():
    assert not sys.flags.optimize and sys.flags.isolated and os.environ["FISH_QA"]=="1"
    runtime = Path(sys.executable).resolve().parents[1]
    core = runtime.parent / "Core/backend"
    sys.path.insert(0, str(core))
    import httpx
    from sqlalchemy import text
    from app.api.qq_events import message
    from app.core.db import connect
    from app.core.version import build_id
    from app.crud.qq import record_state
    from app.models.companionship import CompanionTask
    from app.schemas.companionship import CompanionEdit, CompanionOptions, Trial
    from app.schemas.identity import Revision
    from app.service.agent_settings import AgentSettings
    from app.service.chat import ChatService
    from app.service.companion_scheduler import CompanionScheduler
    from app.service.replies import ReplyService
    from app.stores.kimi import Kimi
    from app.stores.qq import QQClient
    from app.utils.clock import now
    from macapp.profile import Profile
    from macapp.database import connection, sqlalchemy_url

    profile = Profile()
    assert profile.qa and profile.root.parent == Path("/private/tmp")
    assert profile.root.name.startswith("fish-mac-soak-") and profile.pgbin == runtime / "bin"
    assert profile.options()["database_mode"] == "managed"
    network = {"ip_attempts":0}

    def offline(event, args):
        if event in {"socket.getaddrinfo", "subprocess.Popen"} or (
            event == "socket.connect" and args[0].family != socket.AF_UNIX
        ):
            network["ip_attempts"] += 1
            raise PermissionError("Network / subprocess access is not part of this test")

    sys.addaudithook(offline)
    opts = connection(profile, profile.options(), {})
    assert opts["host"] == str(profile.sockets) and opts["dbname"]=="fish_mac"
    engine, db = connect(sqlalchemy_url(opts))
    with engine.connect() as c:
        assert c.scalar(text("show data_directory")) == str(profile.root/"database")
        assert c.scalar(text("show listen_addresses")) == ""
        assert c.scalar(text("select current_setting('fish.instance')"))==sha256(
            profile.keys()["backup"].encode()).hexdigest()[:24]
        assert c.scalar(text("select version_num from alembic_version"))=="0015_companion_cognition"
    bot="synthetic-only"
    counters=dict(mock_generations=0,mock_estimates=0,mock_posts=0,history_inputs=0,denied=0)
    keys=[]

    def infer(request):
        assert request.url.host=="offline.invalid"
        data=json.loads(request.content)
        assert data["model"]=="kimi-k3"
        supplied=json.dumps(data["messages"],ensure_ascii=False)
        lanes=re.findall(r"QA(?:Visitor|Group|Owner)",supplied)
        assert len(set(lanes))<=1, "Cross-scope model input"
        assert "绑定小鱼 " not in supplied
        if request.url.path.endswith("/estimate-token-count"):
            counters["mock_estimates"]+=1
            return httpx.Response(200,json={"data":{"total_tokens":310}})
        assert request.url.path=="/v1/chat/completions"
        counters["mock_generations"]+=1
        counters["history_inputs"]+=int(len(lanes)>1)
        msg={"content":"你好，收到合成消息。"}
        frame={"model":"kimi-k3","choices":[{"finish_reason":"stop","delta" if data["stream"] else "message":msg}]}
        if data["stream"]:
            return httpx.Response(200,text="data: "+json.dumps(frame)+"\n\ndata: [DONE]\n\n")
        return httpx.Response(200,json=frame)

    def deliver(request):
        assert request.url.host=="api.bot.qq.com"
        if request.url.path=="/app/getAppAccessToken":
            return httpx.Response(200,json={"access_token":"fixture","expires_in":7200})
        assert request.url.path in ("/v2/users/owner/messages","/v2/users/visitor/messages","/v2/groups/group/messages")
        payload=json.loads(request.content)
        key=payload.get("msg_id","greeting")
        counters["mock_posts"]+=1
        keys.append(key)
        if key=="wire-gap":
            raise httpx.ReadError("simulated lost delivery acknowledgement")
        return httpx.Response(200,headers={"x-tps-trace-id":"trace-"+key},
            json={"id":"out-"+key,"ext_info":{"ref_idx":"index-"+key}})

    gateway=Kimi("https://offline.invalid/v1","","kimi-k3",httpx.MockTransport(infer))
    qq=QQClient(bot,"synthetic",httpx.MockTransport(deliver))
    agent=AgentSettings(db,bot)
    chat=ChatService(db,bot)
    scheduler=CompanionScheduler(db,chat,qq,None,bot)
    scheduler.routing.sample=lambda *_: ("awake","not_authorized","offline")
    worker=ReplyService(db,gateway,qq)
    worker.runtime.proactive_gate=scheduler.routing.gate

    def ingress(key, lane="Visitor", body=None, quote=None):
        group=lane=="Group"
        actor="member" if group else lane.lower()
        value={"id":key,"timestamp":now().isoformat(),"message_scene":{"ext":["msg_idx="+key]},
               "author":{"id":actor,("member_openid" if group else "user_openid"):actor},
               "content":body or ("QA"+lane+" 合成文本 "+key)}
        if group: value["group_openid"]="group"
        if quote: value["message_reference"]={"message_id":quote}
        event=message("GROUP_AT_MESSAGE_CREATE" if group else "C2C_MESSAGE_CREATE",value,bot,None)
        with db.begin() as tx:
            return chat.receive_qq(tx,event)

    def batch(n, replay):
        def submit(index):
            key=f"cycle-{n}-{index%6}"
            at=monotonic()
            receipt=ingress(key,"Group" if index%2 else "Visitor")
            return {"key":key,"message":receipt.message_id,"run":receipt.run_id,"duplicate":receipt.duplicate,
                    "ms":round((monotonic()-at)*1000,3)}
        items=list(pool.map(submit,[i//2+6*(i%2) for i in range(12)]))
        assert len({i["message"] for i in items})==len({i["run"] for i in items})==6
        assert sum(i["duplicate"] for i in items)==(12 if replay else 6)
        for _ in range(0 if replay else 12):
            assert worker.step(),"Worker failed to process a turn"
        assert not worker.step(),"Unexpected pending work"
        return dict(items=items)

    def seed():
        pair=agent.pairing(Revision(revision=agent.state()["agent"]["revision"]))
        assert ingress("bind","Owner",pair["command"]).status=="skipped" and agent.state()["owner_bound"]
        scheduler.configure(CompanionEdit(revision=scheduler.state()["revision"],
            options=CompanionOptions(start="00:00",end="00:00",wait_minutes=1440)))
        token=Trial(revision=scheduler.state()["revision"],request_id="fixture-hello-001",target="qq")
        task=scheduler.trial(token)
        assert scheduler.trial(token)["id"]==task["id"]
        with db.begin() as tx:
            record_state(tx,bot,"ready")
            tx.get_one(CompanionTask,task["id"]).due=now()-timedelta(seconds=1)
        scheduler.tick()
        assert worker.step() and worker.step()
        scheduler.tick()
        state=scheduler.state()["current_task"]
        assert state["state"]=="waiting" and state["delivery_status"]=="qq_accepted"
        wire=ingress("wire-gap")
        assert worker.step() and worker.step()
        assert chat.run(wire.run_id).status=="delivery_unknown"
        assert ingress("wire-gap").duplicate and not worker.step()
        return dict(task=task["id"],question=state["message_id"],missing_ack=wire.run_id)

    def resume(args):
        scheduler.tick()
        state=scheduler.state()["current_task"]
        assert state["id"]==args["task"] and state["message_id"]==args["question"] and state["state"]=="waiting"
        assert ingress("wire-gap").duplicate and chat.run(args["missing_ack"]).status=="delivery_unknown"
        assert not worker.step()
        proof=batch(args["cycle"],True)
        assert counters["mock_posts"]==counters["mock_generations"]==0
        owner=ingress("owner-answer","Owner",quote="out-greeting")
        assert ingress("owner-answer","Owner",quote="out-greeting").duplicate
        assert worker.step() and worker.step() and not worker.step()
        scheduler.tick()
        answered=scheduler.state()["tasks"][0]
        assert answered["id"]==args["task"] and answered["state"]=="answered"
        assert answered["reply_message_id"]==owner.message_id and answered["reply_channel"]=="qq"
        return dict(**proof,restored=state["id"],linked_reply=owner.message_id,replay_posts=0,replay_runs=0)

    def audit():
        scheduler.tick()
        flags=scheduler.monitor()
        assert not flags["enabled"] and not flags["screen_active"] and flags["memory_runs"]==0
        with engine.connect() as c:
            row=c.execute(text("""
                select count(*) filter (where reason!='owner_binding') as runs,
                  count(*) filter (where status='qq_accepted') as accepted,
                  count(*) filter (where status='delivery_unknown') as unknown,
                  count(*) filter (where status='local_completed') as local_completed,
                  count(*) filter (where reason!='owner_binding' and attempts!=1) as bad_attempts,
                  count(*) filter (where status not in ('qq_accepted','local_completed','delivery_unknown','skipped')) as backlog
                from reply_runs
            """)).mappings().one()
            audit=dict(row)
            audit["identities_wrong"]=c.scalar(text("""
                select count(*) from fish_run_identities i join reply_runs r on i.run_id=r.id
                join messages m on r.trigger_id=m.id
                where i.memory_decision!='denied_no_channel_grant' or
                      (m.external_id like 'cycle-%' and (i.owner_match or i.audience='owner_direct')) or
                      (m.external_id='owner-answer' and not i.owner_match)
            """))
            audit["receipt_errors"]=c.scalar(text("""
                select count(*) from reply_runs r join messages q on r.trigger_id=q.id
                left join outbox o on r.id=o.run_id left join messages a on o.delivered_message_id=a.id
                where (r.status='qq_accepted' and (o.attempts is distinct from 1
                    or o.http_status is distinct from 200 or o.trace_id is distinct from 'trace-'||q.external_id
                    or a.external_id is distinct from 'out-'||q.external_id
                    or a.reply_to is distinct from q.external_id or a.room_id is distinct from q.room_id))
                or (r.status='delivery_unknown' and (q.external_id!='wire-gap'
                    or o.delivered_message_id is not null or o.attempts is distinct from 1))
            """))
            audit["runtime_completed"]=c.scalar(text("select count(*) from fish_runtime_tasks where state='completed'"))
            audit["scheduled"]=flags["tasks"]
            assert not any(audit[k] for k in ("identities_wrong","receipt_errors","bad_attempts","backlog"))
            assert audit["runs"]==audit["runtime_completed"]==audit["accepted"]+2
            assert audit["unknown"]==audit["local_completed"]==1
            assert network["ip_attempts"]==0
            return audit

    def respond(data):
        print(json.dumps(data,ensure_ascii=False),flush=True)

    try:
        with ThreadPoolExecutor(4) as pool:
            respond(dict(ready=True,build=build_id(),pid=os.getpid()))
            for line in sys.stdin:
                req=json.loads(line)
                if req["op"]=="stop":
                    break
                before=dict(counters)
                keys.clear()
                began=monotonic()
                if req["op"]=="seed": result=seed()
                elif req["op"]=="resume": result=resume(req)
                elif req["op"]=="batch": result=batch(req["cycle"], False)
                else: raise ValueError("unknown operation")
                audit_data=audit()
                assert len(keys)==len(set(keys))
                respond(dict(result=result,checks=audit_data,network=network.copy(),sent=list(keys),
                    work_ms=round((monotonic()-began)*1000,3),
                    **{key:value-before[key] for key,value in counters.items()}))
    finally:
        gateway.close()
        qq.close()
        engine.dispose()


if __name__=="__main__":
    os.umask(0o077)
    start()
