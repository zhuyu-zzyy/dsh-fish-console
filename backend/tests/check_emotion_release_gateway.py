"""Measure the real gateway using public lab fixtures. A file entry point permits spawned tool workers."""
import argparse
from datetime import UTC, datetime
import json
from pathlib import Path
from time import monotonic
import start_emotion_dev as cfg
import check_emotion_dialogue_gateway as check
from app.stores.gateway_probe import probe


def exercise(settings_path,dest):
    cfg.DIRECTORY=settings_path
    model=cfg.development_model()
    profile=probe(model.client,model.model)
    profile["profile_key"]=model.profile_key
    (dest/"capabilities.json").write_text(json.dumps(profile,indent=2))
    check.DIRECTORY=dest
    calls=[]
    request=model._request

    async def measured(payload):
        start=monotonic()
        row={"stage":"appraisal" if "response_format" in payload else "generation",
             "with_tools":bool(payload.get("tools")),"messages":len(payload["messages"])}
        try:
            answer=await request(payload)
            row.update(usage=answer.usage,success=True)
            return answer
        except BaseException as exc:
            row.update(success=False,error=type(exc).__name__)
            raise
        finally:
            row["elapsed_ms"]=round((monotonic()-start)*1000)
            calls.append(row)
            (dest/"gw-calls.json").write_text(json.dumps(calls,indent=2))
    model._request=measured
    check.development_model=lambda:model
    result=check.exercise()
    (dest/"kimi-synthetic.json").write_text(json.dumps(result,ensure_ascii=False,indent=2))
    print(profile["features"],len(calls),result["runtime_task"]["rounds"],result["runtime_appraisal"]["appraisal"]["route"])


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("isolated_gateway_config",type=Path)
    parser.add_argument("output",type=Path)
    args=parser.parse_args()
    exercise(args.isolated_gateway_config.resolve(),args.output.resolve())
