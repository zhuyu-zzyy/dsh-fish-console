"""Launch Services smoke + real NSPanel and WKWebView self snapshots on an empty QA profile."""
from pathlib import Path
from installed import *
import plistlib
import uuid

def start(app,out,uid=None):
    uid=uid or str(uuid.uuid4()).upper()
    name="FishCheck-"+uid
    root=Path.home()/"Library/Application Support"/name
    out.mkdir(parents=True,exist_ok=True)
    (out/"profile.txt").write_text(name)
    start=time.monotonic()
    subprocess.run(["/usr/bin/open","-n","-g",str(app.resolve()),"--args","--verify-mac",uid],check=True)
    wait_for(lambda:state(root).get("online") and state(root).get("connected"),60)
    data=state(root)
    print(name, "startup", round(time.monotonic()-start,3),data["app_pid"],data["pet_s"],data["ready_s"],flush=True)
    info=setup(app,name)
    version = plistlib.loads((app / "Contents/Info.plist").read_bytes())["FishRelease"]
    assert data["version"] == version and name.startswith("FishCheck-")
    probe(app,name,out)
    return info


def snapshots(root,sd,w,out,sections,limit=15):
    for name in sections:
        f=root/"runtime"/({"center":"home","chatPage":"chat"}.get(name,name)+".png")
        stamp=f.stat().st_mtime_ns if f.exists() else 0
        menu(root,sd,name)
        wait_for(lambda:f.exists() and f.stat().st_mtime_ns>stamp and f.stat().st_size>10000,limit)
        shutil.copyfile(f,out/f.name)
        print("snapshot",name,f.stat().st_size,flush=True)


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("app",type=Path)
    p.add_argument("out",type=Path)
    p.add_argument("--stay",action="store_true")
    args=p.parse_args()
    root,sd,w=start(args.app,args.out)
    try:
        snapshots(root,sd,w,args.out,["center","role","memory","active","pet"])
    finally:
        if not args.stay:
            menu(root,sd,"quit")
            wait_for(lambda:state(root).get("stopped"))

