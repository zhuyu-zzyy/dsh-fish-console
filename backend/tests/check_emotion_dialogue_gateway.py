"""Exercise the authorized gateway using a fresh synthetic DB, no channel workers or QQ client."""
import json
from pathlib import Path
from time import monotonic
from datetime import datetime, UTC

from alembic import command
from alembic.config import Config
from fastapi.encoders import jsonable_encoder
from sqlalchemy import select
from app.core.config import ROOT
from app.core.db import connect
from app.crud import runtime
from app.models.chat import Outbox, ReplyRun
from app.models.emotion_dialogue import EmotionPin
from app.schemas.chat import InboundMessage
from app.schemas.emotion_dialogue import ConsentEdit, LabMessage
from app.schemas.identity import HomeEdit
from app.schemas.runtime import TaskRequest
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from app.service.dialogue_lab import DialogueLab
from app.service.emotion_events import EmotionEvents
from app.service.replies import ReplyService
from restore_drill import pg_url
from smoke_agent import empty_cluster
from start_emotion_dev import development_model, DIRECTORY

EVIDENCE = ROOT.parent/"docs/evidence/emotion-stage3"
FACT = "17 加 25 等于多少？说出结果，然后用一句话陪我看纸船下水。"
AMBIGUOUS = "我本来以为那幅小画弄丢了，结果却在展板最中间找到了它，还别着一朵纸花。"


def exercise():
    model = development_model()
    probed = json.loads((DIRECTORY/"capabilities.json").read_text())
    assert probed["features"]["structured_output"] is True and probed["model"] == model.model
    report = {"tested_at":datetime.now(UTC).isoformat(), "model":model.model, "capabilities":probed["features"],
              "scope":"disposable synthetic database / public initial role / no channel credentials", "lab":[]}
    with empty_cluster() as work:
        db, sessions = connect(pg_url(work,"runtime_smoke"))
        try:
            with db.begin() as conn:
                cfg=Config(str(ROOT/"alembic.ini"))
                cfg.attributes["connection"]=conn
                command.upgrade(cfg,"head")
            with sessions.begin() as conn: runtime.save_capabilities(conn,model.profile_key,probed)
            settings=AgentSettings(sessions,"")
            settings.update("home",HomeEdit(revision=settings.state()["agent"]["revision"],name="合成实验",enabled=True))
            lab=DialogueLab(sessions,model)
            def run(preset,text,comparison=None):
                handle=lab.start("fixture",preset)["session"]
                try:
                    res=lab.say("fixture",handle,LabMessage(text=text,compare=comparison,consent=True,turn=0))
                    report["lab"].append({"preset":preset,"text":text,"compare":comparison,**jsonable_encoder(res)})
                    assert res["primary"].get("reply") and (not comparison or res["comparison"].get("reply"))
                    return res
                finally: lab.close("fixture",handle)
            run("natural","小鱼，你做得真好！")
            run("natural",AMBIGUOUS)
            compared=run("joy",FACT,"subdued")
            assert all("42" in x["reply"] or "四十二" in x["reply"] for x in [compared["primary"],compared["comparison"]])
            run("concern","我今天有点担心第一次上台。")
            run("calm","在窗边陪我坐一会儿吧。","disappointed")
            chat=ChatService(sessions)
            bridge=EmotionEvents(sessions)
            worker=ReplyService(sessions,model)
            worker.runtime.emotions=bridge
            def run_result(r):
                start=monotonic()
                assert worker.step() and worker.step()
                with sessions() as conn:
                    record=conn.get_one(ReplyRun,r.run_id)
                    p=conn.get(EmotionPin,r.run_id)
                    task=runtime.view(conn,r.run_id)
                    assert task["state"]=="completed"
                    return {"id":record.id,"reply":conn.get_one(Outbox,record.id).text,"status":record.status,
                            "rounds":task["rounds"],"tools":task["tools"],"trace":record.context_trace,
                            "appraisal":p.appraisal if p else None,"usage_final_round":record.usage,
                            "elapsed_ms":round((monotonic()-start)*1000)}
            def inbound(key,text):
                return chat.receive(InboundMessage(bot_id="lab-fish",kind="direct",conversation_key="public",
                        sender_id="synthetic",display_name="合成测试者",message_id=key,text=text))
            initial=inbound("baseline",FACT)
            report["runtime_off"]=run_result(initial)
            for key in ("run-"+str(initial.run_id),"home"):
                current=bridge.consent(key)
                bridge.consent(key,ConsentEdit(stamp=current["stamp"],revision=current["revision"],derive=True,semantic=True,expression=True))
            report["runtime_appraisal"]=run_result(inbound("semantic",AMBIGUOUS))
            report["runtime_praise"]=run_result(inbound("praise","小鱼你真棒！"))
            report["runtime_task"]=run_result(chat.submit_task(TaskRequest(request_id="sum-test",required_tool="add_numbers",
                      instruction="请计算 17 加 25，最后明确给出结果。")))
            assert report["runtime_task"]["rounds"]>=2 and "42" in report["runtime_task"]["reply"]
        finally:
            db.dispose()
            model.close()
    return report


if __name__ == "__main__":
    result=exercise()
    EVIDENCE.mkdir(parents=True,exist_ok=True)
    (EVIDENCE/"kimi-synthetic.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
    for item in result["lab"]:
        print(item["preset"],item["appraisal"]["route"],item["appraisal"]["elapsed_ms"],item["primary"]["elapsed_ms"])
    print("runtime",result["runtime_appraisal"]["appraisal"],result["runtime_task"]["rounds"])
