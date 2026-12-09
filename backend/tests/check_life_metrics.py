"""Repeatable simulation metrics and data for the acceptance charts. No application bootstrap."""
from datetime import datetime, timedelta
import hashlib
import json
from pathlib import Path
from statistics import median
from time import perf_counter

from app.core.config import ROOT
from app.emotion_engine import engine, life
from app.schemas.emotion import Personality
from app.schemas.emotion_life import LifeExperiment, LifeSchedule
from app.service.life_lab import run

START=datetime.fromisoformat("2026-12-09T06:00:00+08:00")
OUT=ROOT.parent/"docs/evidence/emotion-stage5"


def main():
    from fastapi.encoders import jsonable_encoder
    report={}
    for days, scenario in [(1,"routine"),(7,"routine"),(30,"routine"),(30,"idle"),(7,"praise"),(7,"failure")]:
        body=LifeExperiment(start=START,days=days,scenario=scenario,seed=42,restart_minute=days*720)
        times=[]
        for _ in range(5):
            start=perf_counter();result=run(body);times.append((perf_counter()-start)*1000)
        encoded=json.dumps(jsonable_encoder(result),sort_keys=True,ensure_ascii=False,separators=(",",":"))
        assert encoded==json.dumps(jsonable_encoder(run(body)),sort_keys=True,ensure_ascii=False,separators=(",",":"))
        (OUT/f"series-{scenario}-{days}.json").write_text(encoded)
        rows=result["samples"]
        report[f"{scenario}-{days}"]={"samples":len(rows),"events":len(result["events"]),"switches":len(result["scenes"]),
            "valence":[min(r["valence"] for r in rows),max(r["valence"] for r in rows)],
            "energy":[min(r["energy"] for r in rows),max(r["energy"] for r in rows)],
            "immediate_peak":max(r["intensity"] for r in rows),
            "median_ms":round(median(times),2),"max_ms":round(max(times),2),
            "restart_equal":result["restart"]["same_state"],"sha256":hashlib.sha256(encoded.encode()).hexdigest()}
    traits=Personality();anchor=engine.baseline(traits,START);schedule=LifeSchedule(enabled=True)
    def cost(days):
        wall=START+timedelta(days=days)
        def project():
            current=engine.project(anchor,traits,wall)
            return engine.describe(current,traits,schedule)
        project()
        t=perf_counter()
        for _ in range(5000):
            project()
        return round((perf_counter()-t)*1e6/5000,2)
    report["projection_us"]={str(d):cost(d) for d in (1,30,3650)}
    (OUT/"metrics.json").write_text(json.dumps(report,indent=2))
    print(json.dumps({k:[v["samples"],v["median_ms"]] for k,v in report.items() if "samples" in v}))


if __name__=="__main__":
    main()
