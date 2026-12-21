"""Launch an isolated service/renderer pair, collect anonymized evidence, always request shutdown."""
import argparse
import http.client
import json
import os
import tomllib
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time
import tempfile

HERE = Path(__file__).resolve().parents[2]
def check(bundle, out):
    ev = HERE.parent/"dev/macos-acceptance"
    out.mkdir(mode=0o700, parents=True,exist_ok=True)
    base = Path(tempfile.mkdtemp(prefix="Mac 验收 ",dir=out))
    packaged = bundle and (bundle/"Contents/Resources/Runtime").is_dir()
    if packaged:
        root = bundle/"Contents/Resources/Core"
        pyroot = bundle/"Contents/Resources/Runtime/bin"
        binary = bundle/"Contents/Helpers/FishPet"
    else:
        root, pyroot, binary = HERE, Path(sys.executable).parent, ev/"pet-controls/FishPet"
    env = dict(HOME=os.environ["HOME"], LANG="en_US.UTF-8", PATH="/usr/bin:/bin", PYTHONNOUSERSITE="1",
               PYTHONPATH=str(root/"backend") + ("" if packaged else ":" + str(ev/"dev-tools/site")),
               FISH_PGBIN=str(pyroot if packaged else "/opt/homebrew/opt/postgresql@18/bin"),
               FISH_NODE=str(pyroot/"node" if packaged else "/opt/homebrew/bin/node"),
               FISH_LOGS=str(base/"Logs"), FISH_QA="1", FISH_HOME=str(base/"Data"),
               FISH_APP_VERSION=tomllib.loads((root/"backend/pyproject.toml").read_text())["project"]["version"], FISH_STUDIO_COOKIES="mac130",
               FISH_MAC_NATIVE=str(binary))
    proc = subprocess.Popen([str(pyroot/"python3.13" if not packaged else pyroot/"python3"), "-Bs", "-m", "macapp.supervisor"],
                            cwd=root/"backend", env=env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    def send(action):
        proc.stdin.write(json.dumps(dict(action=action))+"\n")
        proc.stdin.flush()
    events = queue.Queue()
    def consume():
        for line in proc.stdout:
            events.put(json.loads(line))
        events.put({"kind":"stopped"})
    threading.Thread(target=consume,daemon=True).start()
    send("start")
    try:
        deadline=time.monotonic()+60
        with (base/"status.jsonl").open("w") as log:
            while time.monotonic() < deadline:
                e=events.get(timeout=35)
                if e["kind"]=="bound":
                    ticket=e.pop("native")
                assert e["kind"]!="vault"
                print(e, flush=True)
                log.write(json.dumps(e,ensure_ascii=False)+"\n")
                if e["kind"] in ("fault","stopped"):
                    raise RuntimeError(str(e))
                if e.get("online") and e.get("connected"):
                    port = e["port"]
                    for path, hdr, status in [("/health",{},403),("/v1/desktop/messages",{},403),("/_app/open",{},403),
                                              ("/_app/open",{"X-Fish-Native":ticket},200)]:
                        s=http.client.HTTPConnection("127.0.0.1",port,timeout=3)
                        s.request("GET",path,headers=hdr)
                        r=s.getresponse()
                        assert r.status==status,(path,r.status)
                        r.read()
                        s.close()
                    assert e["scale"]==50 and e["muted"]
                    return
            raise TimeoutError()
    finally:
        if proc.poll() is None:
            send("quit")
        print("exit",proc.wait(45),str(base))
        assert proc.returncode==0

if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("output",type=Path)
    ap.add_argument("--bundle",type=Path)
    options=ap.parse_args()
    check(options.bundle.resolve() if options.bundle else None, options.output.resolve())

