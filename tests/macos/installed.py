"""Collect evidence from a specific local install. No production service, shell or user UI control."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time


def proc(pid):
    return subprocess.check_output(["/bin/ps", "-p", str(pid), "-o", "pid=,ppid=,rss=,%cpu=,comm="], text=True).strip()


def state(root):
    return json.loads((root/"runtime/status.json").read_bytes())


def wait_for(fn, limit=30):
    end=time.monotonic()+limit
    while time.monotonic()<end:
        try:
            result=fn()
            if result:
                return result
        except (OSError,KeyError,ValueError):
            pass
        time.sleep(.25)
    raise AssertionError("未在期限内达到要求的本机状态")


def setup(app, prof):
    app=app.resolve()
    assert app.name=="小肥鱼.app" and app.is_relative_to(Path(__file__).resolve().parents[3]/"dev/macos-acceptance")
    assert prof in ("FishCompanionMainDev","FishCompanionMacDev","FishCompanionRC") or prof.startswith("FishCheck-")
    root=Path.home()/"Library/Application Support"/prof
    s=state(root)
    assert s["online"] and s["qq_state"]=="未配置" and s["kimi_last"]=="未调用"
    assert str(app)+"/Contents/MacOS/FishCompanion" in proc(s["app_pid"])
    assert str(app)+"/Contents/Resources/Runtime/bin/python3" in proc(s["supervisor_pid"])
    sockdir=Path("/private/tmp")/f"fish-mac-{os.getuid()}-{hashlib.sha256(os.fsencode(root)).hexdigest()[:14]}"
    os.environ.update(FISH_MAC_PORT=str(s["port"]),FISH_MAC_DESKTOP=str(root/"desktop"), FISH_MAC_SOCKET_DIR=str(sockdir))
    sys.path.insert(0,str(app/"Contents/Resources/Core/backend"))
    from app.stores.pet_window import PetWindow
    window=PetWindow(root/"desktop")
    return root, sockdir, window


def menu(root, sockdir, op):
    from app.stores.pet_window import control_mac,device_key
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(4)
        sock.connect(str(sockdir/"actions.sock"))
        challenge=sock.makefile("rb").readline(34)
        assert len(challenge)==33
        data=(op+"\n").encode("ascii")
        sock.sendall(control_mac(device_key(root/"desktop"),challenge,data)+b" "+data)


def probe(app, prof, out, quit_app=False):
    root, sd, w=setup(app,prof)
    out.mkdir(parents=True,exist_ok=True)
    before=state(root)
    all_processes=[proc(before[k]) for k in ["app_pid","supervisor_pid","backend_pid","pg_pid","host_pid","pid"]]
    assert all(str(app.resolve())+"/Contents" in line for line in all_processes)
    info=w.request("status")
    assert info["connected"] and info["muted"] and info["scale"]==50
    if prof.startswith("FishCheck-"):
        src=root/"desktop/preview.png"
        prev=src.stat().st_mtime_ns if src.exists() else 0
        w.request("studioSnapshot")
        wait_for(lambda:src.stat().st_mtime_ns>prev and src.stat().st_size>1000)
        shutil.copyfile(src,out/"renderer.png")
    (out/"startup.json").write_text(json.dumps({"state":before,"processes":all_processes,"view":{
        k:info.get(k) for k in ["connected","scene","scale","visible","muted","metrics","geometry"]}},indent=2,ensure_ascii=False))
    print("app verified",before)
    if not prof.startswith("FishCheck-"):
        w.request("hide")
        assert not w.request("status")["visible"]
        for _ in range(10):
            subprocess.run(["/usr/bin/open",str(app.resolve())],check=True)
        wait_for(lambda:w.request("status")["visible"] and w.request("status")["connected"])
        after=state(root)
        assert all(after[k]==before[k] for k in ["app_pid","supervisor_pid","backend_pid","pid","pg_pid"])
        (out/"repeat.json").write_text(json.dumps({"launches":10,"restored":True,"same_pids":True, "status":after},indent=2,ensure_ascii=False))
        print("repeat opens verified")
    if quit_app:
        menu(root,sd,"quit")
        wait_for(lambda:state(root).get("stopped"))
        wait_for(lambda:subprocess.run(["ps","-p",str(before["app_pid"])],capture_output=True).returncode==1)
        print("process exit confirmed")


if __name__=="__main__":
    par=argparse.ArgumentParser()
    par.add_argument("app",type=Path)
    par.add_argument("profile")
    par.add_argument("output",type=Path)
    par.add_argument("--quit",action="store_true")
    o=par.parse_args()
    probe(o.app,o.profile,o.output,o.quit)

