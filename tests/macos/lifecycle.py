"""Local installation fault drills. Requires a fresh QA profile, no real accounts."""
from windows import *
from datetime import datetime
import signal
import http.client
import socket


def ps(pid, fmt):
    return subprocess.run(["/bin/ps","-ww","-p",str(pid),"-o",fmt],capture_output=True,text=True).stdout.strip()


class Drills:
    def __init__(self,app,out):
        self.app=app.resolve()
        self.out=out.resolve()
        self.out.mkdir(parents=True,exist_ok=False)
        self.uid=str(uuid.uuid4()).upper()
        self.name="FishCheck-"+self.uid
        self.root=Path.home()/"Library/Application Support"/self.name
        assert not self.root.exists() and self.app.name=="小肥鱼.app"
        assert self.app.is_relative_to(Path(__file__).resolve().parents[3]/"dev/macos-acceptance")
        self.sd=Path("/private/tmp")/f"fish-mac-{os.getuid()}-{hashlib.sha256(os.fsencode(self.root)).hexdigest()[:14]}"
        assert not self.sd.exists()
        self.record=[]

    def read(self):
        return state(self.root)
    def await_(self,fn,limit=40):
        return wait_for(lambda:s if fn(s:=self.read()) else False,limit)
    def trace(self,event,**info):
        row=dict(event=event,at=datetime.now().isoformat())|info
        print(row,flush=True)
        self.record.append(row)
        (self.out/"lifecycle.json").write_text(json.dumps(self.record,ensure_ascii=False,indent=2))
    def verify(self,s):
        assert ps(s["app_pid"],"args=")==str(self.app/"Contents/MacOS/FishCompanion")+" --verify-mac "+self.uid
        assert ps(s["supervisor_pid"],"ppid=")==str(s["app_pid"])
        assert str(self.app)+"/Contents/Resources/Runtime/bin/python3" in ps(s["supervisor_pid"],"comm=")
        if s.get("online"):
            assert s["kimi_last"]=="未调用" and s["qq_state"]=="未配置" and s["port"] not in (18764,18801)
    def menu(self,name):
        self.verify(self.read())
        menu(self.root,self.sd,name)
    def launch(self):
        subprocess.run(["/usr/bin/open","-n","-g",self.app,"--args","--verify-mac",self.uid],check=True,timeout=15)
    def fault(self,field,parent,kind,sig=signal.SIGKILL):
        data=self.read()
        self.verify(data)
        pid=data[field]
        assert pid>1 and ps(pid,"ppid=")==str(data[parent])
        command=ps(pid,"args=")
        assert command.startswith(str(self.app)+"/Contents/") and kind in command
        os.kill(pid,sig)
        self.trace("interrupt",component=field,old=pid,signal=sig.name)
        return pid

    def quit(self):
        s=self.read()
        if s.get("stopped"):return
        self.menu("quit")
        wait_for(lambda:self.read().get("stopped"),65)
        ids=[s.get(key,0) for key in ("app_pid","supervisor_pid","host_pid","pid","backend_pid","guard_pid","pg_pid")]
        wait_for(lambda:all(not ps(pid,"comm=") for pid in ids if pid),25)
        self.trace("exited",pids=ids)

    def run(self):
        root,sd,w=start(self.app,self.out,self.uid)
        assert sd==self.sd
        before=self.read()
        self.verify(before)
        self.trace("startup",server=before["backend_pid"],pg=before["pg_pid"],pet_s=before["pet_s"],ready_s=before["ready_s"])
        assert ps(before["pg_pid"],"ppid=")==str(before["guard_pid"])
        self.menu("hide")
        self.await_(lambda s:not s["visible"] and s["opened"] and not s["connected"])
        assert w.routing_presence()!="interactive"
        self.menu("qaShowPet")
        self.await_(lambda s:s["visible"] and s["connected"])
        self.trace("hidden_then_restored")
        self.menu("close")
        self.await_(lambda s:not s["opened"] and s["online"])
        time.sleep(4)
        assert not self.read()["opened"] and not ps(before["pid"],"comm=")
        self.menu("qaShowPet")
        after=self.await_(lambda s:s["connected"] and s["pid"]!=before["pid"])
        assert after["backend_pid"]==before["backend_pid"]
        self.trace("renderer_only_close",old=before["pid"],new=after["pid"])
        for op,value in [("qaLock",["lock"]),("qaSleep",["lock","sleep"]),("qaWake",["lock"]),("qaUnlock",[])]:
            self.menu(op)
            self.await_(lambda s:s["paused"]==value and s["visible"]==bool(not value))
        self.menu("qaNetwork")
        assert self.read()["backend_pid"]==before["backend_pid"]
        self.trace("synthetic_lock_sleep_wake_unlock_network")
        for path,method in (("/v1/settings/desktop","GET"),("/_app/open","GET"),("/mac","GET"),
                            ("/v1/browser/session","GET"),("/v1/desktop/events","GET"),("/_app/change/mute","POST"),
                            ("/v1/mac/permit","POST")):
            c=http.client.HTTPConnection("127.0.0.1",before["port"],timeout=3)
            c.request(method,path,headers={"X-Fish-Native":"untrusted","Origin":"http://unrelated.invalid"})
            assert c.getresponse().status==403
            c.close()
        self.trace("denied_unauthenticated",requests=7)
        for _ in range(4):self.launch()
        time.sleep(2)
        s=self.read()
        assert all(s[k]==after[k] for k in ["backend_pid","supervisor_pid","app_pid","pg_pid","pid"])
        self.trace("concurrent_launch",preserved=True)
        for field,parent,kind,sig in [
            ("pid","host_pid","/Helpers/FishPet",signal.SIGKILL),
            ("backend_pid","supervisor_pid","-m macapp.service",signal.SIGKILL),
            ("pg_pid","guard_pid","/bin/postgres",signal.SIGINT),
            ("supervisor_pid","app_pid","-m macapp.supervisor",signal.SIGKILL)]:
            old=self.read()
            stamp=time.monotonic()
            pid=self.fault(field,parent,kind,sig)
            s=self.await_(lambda t:t.get("online") and t.get("connected") and t.get(field) and t[field]!=pid,65)
            self.verify(s)
            assert s["scale"]==50 and s["muted"] and s["app_pid"]==old["app_pid"]
            if field=="pid": assert old["backend_pid"]==s["backend_pid"]
            if field=="backend_pid":assert old["pid"]==s["pid"]
            if field=="supervisor_pid":
                wait_for(lambda:all(not ps(old[k],"comm=") for k in ("backend_pid","pg_pid","host_pid","pid","guard_pid")),25)
            self.trace("recovered",component=field,new=s[field],seconds=round(time.monotonic()-stamp,2))
        self.quit()
        self.faults()

    def faults(self):
        owner=self.root/"database/fish-owner.json"
        original=owner.read_bytes()
        owner.write_bytes(b'{"instance":"invalid-qa"}')
        try:
            self.launch()
            state=self.await_(lambda s:s.get("retry_stopped") and s.get("ready"),60)
            assert state["backend_pid"]==state["pg_pid"]==0 and not state["online"]
            self.trace("invalid_identity_blocked")
        finally:
            owner.write_bytes(original)
        self.menu("qaRetry")
        self.await_(lambda s:s.get("online") and s.get("connected"))
        self.trace("verified_manual_retry")
        self.quit()
        prefs=self.root/"config/application.json"
        prefs.write_bytes(b'{"invalid fixture"')
        self.launch()
        self.await_(lambda s:s.get("retry_stopped"),50)
        self.menu("qaRecover")
        self.await_(lambda s:s.get("online") and s.get("connected"))
        assert any(p.read_bytes()==b'{"invalid fixture"' for p in (self.root/"backups").glob("connection-*.disabled"))
        assert json.loads(prefs.read_text())["offline_recovery"]
        self.trace("corrupt_config_preserved_and_returned_to_local")
        self.quit()
        self.launch()
        self.await_(lambda s:s.get("online") and s.get("connected"),45)
        self.trace("cold_restart")
        self.quit()

if __name__=="__main__":
    test=Drills(Path(sys.argv[1]),Path(sys.argv[2]))
    try:
        test.run()
        test.trace("passed")
    finally:
        if (test.root/"runtime/status.json").exists() and not test.read().get("stopped"):
            test.quit()
