"""Render only the isolated fixture pet, with the production native binary and original art."""

import asyncio, json, os, sys, tempfile, shutil, subprocess, errno, time
from pathlib import Path
from app.core.desktop_assets import AVATAR, BACKEND

sys.path.insert(0, str(BACKEND / "scripts"))
from build_pet import native_binary
from desktop_isolation import barrier as guarded

OUT = Path(os.environ["FISH_DESKTOP_QA_OUTPUT"]).resolve()
PRIVATE = OUT
JS = r"""
const baselineReceive=window.fishReceive;
async function portraitWidth() {
  player.setReduced(true); // Compare the reference poses, including the midpoint of the swing.
  try {
    await new Promise(requestAnimationFrame);
    return await new Promise(resolve => requestAnimationFrame(() => {
      const canvas=$('avatar'), gl=canvas.getContext('webgl');
      const {width, height}=canvas, pixels=new Uint8Array(width*height*4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      let left=width, right=-1;
      for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
        if(pixels[(y*width+x)*4+3]<128) continue;
        left=Math.min(left,x); right=Math.max(right,x);
      }
      resolve({painted:(right-left+1)*canvas.clientWidth/width, stage:[canvas.clientWidth,canvas.clientHeight]});
    }));
  } finally { player.setReduced(false); }
}
window.fishReceive = async m => {
 if(m.kind!=='qa'){baselineReceive(m);return}
 try {
   if(m.op==='scene'){
     showSettings(false);
     const s=$('scene');s.value=m.value;s.dispatchEvent(new Event('change'));
     const until=Date.now()+8000;
     while((currentScene!==m.value || $('avatar').dataset.fishScene!==m.value) && Date.now()<until)await new Promise(r=>setTimeout(r,30));
     if(currentScene!==m.value)throw Error('missing scene '+m.value);
     if($('expression').querySelector('option[value="action:turn"]'))throw Error('removed turn action in menu');
   }
   if(m.op==='expression'){chooseExpression(m.value);}
   if(m.op==='drag'){for(const [phase,x,y] of [['start',0,0],['move',m.x,m.y],['end',m.x,m.y]])post({kind:'drag',phase,x,y});}
   if(m.op==='night'){
     const t={state:'IDLE',revision:0,since:0}; const c={activity:()=>t};
     const p=createAvatarPlayer(c,()=>0,false,{now:()=>0,hour:()=>23});
     if(p.scene(120001)!=='sleep')throw Error('night');
     p.setReduced(true);if(p.scene(120002)!=='main')throw Error('reduced');
   }
   await new Promise(r=>setTimeout(r,300));
   const framing=m.measurePortrait ? await portraitWidth() : undefined;
   post({kind:'qa',op:m.op,scene:currentScene,framing,expression:selectedExpression,caption:$('detail').textContent,
       edge:!edgePeek.hidden,chatHidden:$('chat').hidden,view:viewSnapshot()});
 }catch(e){post({kind:'qa',error:e.message})}
};
"""


async def main():
    os.umask(0o077)
    OUT.mkdir(parents=True, exist_ok=True)
    evidence = {"scenes": [], "actions": []}
    with tempfile.TemporaryDirectory(prefix="fish-native4-", dir="/private/tmp") as tmp:
        directory = Path(tmp)
        assets = directory / "avatar"
        shutil.copytree(AVATAR, assets)
        with (assets / "desktop/pet.js").open("a") as f:
            f.write("\n" + JS)
        native = native_binary(directory)
        barrier = guarded(
            f'(version 1)(allow default)(deny file-read* file-write* (subpath "{Path.home()}/.dsh") (subpath "/Applications/DeepSeek Harness.app"))(deny network-outbound (remote ip))',
        )
        guard = subprocess.run(
            [
                *barrier,
                sys.executable,
                "-c",
                "import os,sys,errno;\nfor path in sys.argv[1:]:\n try:os.stat(path)\n except OSError as e: assert e.errno==errno.EPERM\n else: raise AssertionError()",
                str(Path.home() / ".dsh"),
                "/Applications/DeepSeek Harness.app",
            ]
        )
        assert guard.returncode == 0
        env = dict(os.environ, FISH_PET_GEOMETRY=str(directory / "geometry.plist"))
        for restart in [False, True]:
            p = await asyncio.create_subprocess_exec(
                *barrier,
                str(native),
                str(assets),
                stdin=-1,
                stdout=-1,
                stderr=-3,
                env=env,
            )

            async def send(kind, **data):
                p.stdin.write((json.dumps(dict(kind=kind, **data)) + "\n").encode())
                await p.stdin.drain()

            async def until(kind):
                async with asyncio.timeout(18):
                    while line := await p.stdout.readline():
                        v = json.loads(line)
                        if v["kind"] == "error":
                            raise ValueError(v)
                        if v["kind"] == kind:
                            assert "error" not in v, v
                            return v
                raise ValueError("window exited")

            async def qa(op, **kw):
                await send("qa", op=op, **kw)
                return await until("qa")

            async def geometry():
                await send("geometry")
                return await until("geometry")

            async def shot(name):
                await asyncio.sleep(0.4)
                frame = await geometry()
                result = subprocess.run(
                    [
                        "/usr/sbin/screencapture",
                        "-x",
                        "-o",
                        "-l",
                        str(frame["window"]),
                        str(OUT / (name + ".png")),
                    ],
                    capture_output=True,
                )
                if result.returncode:
                    raise RuntimeError(
                        "pet-only screenshot refused: " + result.stderr.decode()
                    )

            try:
                await until("ready")
                await send(
                    "bind",
                    generation=1,
                    voice=False,
                    rotation={"swing": 84, "eat_rice": 36},
                    preferences={
                        "scale": 68 if restart else 100,
                        "scene": "main",
                        "expression": "auto",
                        "reduced": False,
                    },
                )
                if restart:
                    await asyncio.sleep(0.7)
                    v = await geometry()
                    assert (
                        v["docked"]
                        and v["x"] == evidence["parked"]["x"]
                        and v["y"] == evidence["parked"]["y"]
                    ), v
                    evidence["restart_geometry"] = True
                    await send("recall")
                    await asyncio.sleep(0.4)
                    assert not (await geometry())["docked"]
                    evidence["recall"] = True
                    break
                assert (await qa("night"))["chatHidden"]
                portraits = {}
                for scene in ["main", "swing", "eat_rice", "sleep"]:
                    v = await qa("scene", value=scene, measurePortrait=scene != "sleep")
                    assert v["scene"] == scene
                    if scene != "sleep":
                        portraits[scene] = v["framing"]
                    await shot("pet-" + scene)
                    evidence["scenes"].append(scene)
                    choices = (
                        ["action:front", "action:blink", "action:glance"]
                        if scene == "main"
                        else ["closed"]
                        if scene == "sleep"
                        else ["happy", "random"]
                    )
                    for value in choices:
                        await qa("expression", value=value)
                        evidence["actions"].append(scene + "/" + value)
                widths = [p["painted"] for p in portraits.values()]
                assert min(widths) > 0 and max(widths) / min(widths) <= 1.08, portraits
                assert len({tuple(p["stage"]) for p in portraits.values()}) == 1, portraits
                evidence["portrait_framing"] = portraits
                await qa("scene", value="main")
                await send("control", generation=1, id="scale", name="scale", value=68)
                before = await geometry()
                await qa("drag", x=-60, y=-35)
                after = await geometry()
                assert (before["x"], before["y"]) != (after["x"], after["y"])
                v = await qa("drag", x=7000, y=0)
                assert v["edge"]
                await shot("pet-peek")
                evidence["parked"] = await geometry()
                assert evidence["parked"]["docked"]
                await send("hide")
                await asyncio.sleep(0.3)
                assert not (await geometry())["visible"]
                await send("front")
                await asyncio.sleep(0.3)
                assert (await geometry())["visible"]
            finally:
                p.stdin.close()
                await asyncio.wait_for(p.wait(), 6)
    evidence["dsh_unreadable"] = True
    evidence["night_and_reduced"] = True
    (PRIVATE / "native.json").write_text(json.dumps(evidence, indent=2))
    print(json.dumps(evidence))


asyncio.run(main())
