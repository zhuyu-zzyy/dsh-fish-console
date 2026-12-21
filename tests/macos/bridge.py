"""Exercise the real WKWebView, authenticated bridge, and user-visible state on a QA profile."""
from windows import *


def exercise(app, out):
    if (out/"profile.txt").exists():
        name=(out/"profile.txt").read_text()
        assert name.startswith("FishCheck-")
        root,sd,w=setup(app,name)
    else:
        root,sd,w=start(app,out)
    rows=[]
    old=state(root)
    def check(op,field,expected):
        trace=root/"runtime/bridge-stage"
        before=trace.stat().st_mtime_ns if trace.exists() else 0
        menu(root,sd,op)
        try:
            wait_for(lambda: trace.stat().st_mtime_ns>before and trace.read_text().startswith("approved ") and
                     state(root).get(field)==expected,12)
        finally:
            result={"button":op,field:state(root).get(field),"trace":trace.read_text() if trace.exists() else "missing"}
            rows.append(result)
            print(result,flush=True)
            (out/"actions.json").write_text(json.dumps(rows,indent=2))
    try:
        snapshots(root,sd,w,out,["pet"])
        check("qaHide","visible",False)
        check("qaShow","visible",True)
        menu(root,sd,"qaClose")
        time.sleep(.5)
        snapshots(root,sd,w,out,["center"])
        check("qaDnd","dnd",True)
        check("qaDnd","dnd",False)
        check("qaMute","muted",False)
        check("qaMute","muted",True)
        snapshots(root,sd,w,out,["role","memory","active","chatPage","agent","qq","system","setup","emotion"])
        assert state(root)["backend_pid"]==old["backend_pid"]
    finally:
        menu(root,sd,"quit")
        wait_for(lambda:state(root).get("stopped"))
        for key in ["pid","host_pid","pg_pid","backend_pid","app_pid","supervisor_pid"]:
            wait_for(lambda:subprocess.run(["ps","-p",str(old[key])],capture_output=True).returncode==1,12)
        print("full exit verified")
        (out/"exit.json").write_text(json.dumps({"exit":True,"app_pid":old["app_pid"]}))


if __name__=="__main__":
    exercise(Path(sys.argv[1]).resolve(),Path(sys.argv[2]))
