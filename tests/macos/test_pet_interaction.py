"""Synthetic AppKit + WebKit gestures. Only throwaway QA copies contain the driver.

Run on a Mac with the build toolchain, e.g.
python3 tests/macos/test_pet_interaction.py /private/evidence
No system keyboard simulation, desktop capture, network, model or app profile.
"""
import asyncio
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

PROJECT = Path(__file__).resolve().parents[2]
AVATAR = PROJECT / "lib/avatar"
MENU = r"""
  NSMutableDictionary *actions = [NSMutableDictionary dictionary];
  for (NSMenuItem *entry in menu.itemArray) {
    if (entry.representedObject) actions[entry.representedObject] = entry.title;
    for (NSMenuItem *option in entry.submenu.itemArray)
      if (option.representedObject) actions[option.representedObject] = option.title;
  }
  emit(@{@"kind":@"qaMenu", @"items":actions,
         @"nonactivating":@((self.panel.styleMask & NSWindowStyleMaskNonactivatingPanel) != 0),
         @"fullScreenAuxiliary":@((self.panel.collectionBehavior & NSWindowCollectionBehaviorFullScreenAuxiliary) != 0),
         @"allSpaces":@((self.panel.collectionBehavior & NSWindowCollectionBehaviorCanJoinAllSpaces) != 0)});
  {
    NSMenu *child = scenes;
    NSTimer *stop = [NSTimer timerWithTimeInterval:.28 repeats:NO block:^(NSTimer *t){
      [child cancelTracking];
    }];
    [[NSRunLoop mainRunLoop] addTimer:stop forMode:NSRunLoopCommonModes];
    [child popUpMenuPositioningItem:nil atLocation:NSEvent.mouseLocation inView:nil];
    emit(@{@"kind":@"qaScenePopup", @"count":@(child.numberOfItems)});
  }
  [menu performActionForItemAtIndex:1];
"""
DRIVER = r"""
const normal = window.fishReceive;
window.fishReceive = m => {
  if (m.kind !== 'qa') return normal(m);
  const words = $('words'), figure = $('avatar');
  if (m.op === 'menu') figure.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,button:2}));
  if (m.op === 'tap') {
    for (const type of ['pointerdown','pointerup'])
      figure.dispatchEvent(new PointerEvent(type,{screenX:20, screenY:20, pointerId:1, bubbles:true}));
  }
  if (m.op === 'drag') {
    post({kind:'drag',phase:'start',x:10,y:10});
    post({kind:'drag',phase:'move',x:10+m.dx,y:10+m.dy});
    post({kind:'drag',phase:'end',x:10+m.dx,y:10+m.dy});
  }
  if (m.op === 'composing') {
    words.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    words.value='测试中文';
    $('compose').requestSubmit();
    words.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true}));
  }
  if (m.op === 'escape') {
    words.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
    words.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  }
  if (m.op === 'send') $('compose').requestSubmit();
  post({kind:'qaResult',op:m.op,chat:!$('compose').hidden,words:words.value.length,
        sending:$('send').disabled,voice:voiceOn,scale:$('scale').valueAsNumber});
};
"""


def instrument(tmp):
    art = tmp / "avatar"
    shutil.copytree(AVATAR, art)
    with (art / "desktop/pet.js").open("a") as page:
        page.write("\n" + DRIVER)
    native = art / "desktop/FishPet.m"
    original = native.read_text()
    show = "[menu popUpMenuPositioningItem:nil atLocation:NSEvent.mouseLocation inView:nil];"
    assert original.count(show) == 1
    native.write_text(original.replace(show, MENU))
    subprocess.run(["/usr/bin/xcrun","clang","-DFISH_STANDALONE","-fobjc-arc","-O2",
                    "-mmacosx-version-min=13","-framework","AppKit","-framework","WebKit",
                    "-framework","AVFoundation","-Wl,-sectcreate,__TEXT,__info_plist,backend/desktop/Info.plist",
                    str(native),"-o",str(tmp/"FishPet")],check=True,cwd=PROJECT)


async def check(tmp, restored=False):
    geometry = tmp / "geometry.plist"
    if not restored:
        geometry.write_bytes(plistlib.dumps({"VisualTestWindow":1}))
    env = {name:os.environ[name] for name in ("PATH","LANG","TMPDIR","HOME","USER") if name in os.environ}
    env.update(FISH_PET_GEOMETRY=str(geometry), FISH_APP_WINDOW="main")
    proc = await asyncio.create_subprocess_exec(str(tmp/"FishPet"),str(tmp/"avatar"),cwd=tmp,env=env,
        stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE)
    events = []

    async def send(kind, **fields):
        proc.stdin.write((json.dumps(dict(kind=kind,generation=1,**fields))+"\n").encode())
        await proc.stdin.drain()

    async def read(kind):
        while True:
            msg=json.loads(await asyncio.wait_for(proc.stdout.readline(),5))
            assert msg["kind"]!="error",msg
            events.append(msg)
            if msg["kind"]==kind:
                return msg

    async def qa(op, **fields):
        await send("qa",op=op,**fields)
        result=await read("qaResult")
        assert result["op"]==op
        return result

    async def frame():
        await asyncio.sleep(.22)
        await send("geometry")
        return await read("geometry")

    try:
        await read("ready")
        await send("bind",name="小肥鱼",chatEnabled=True,chatIdentity=["qa"],offline=False,desktopByDefault=True,
                   voice=False,preferences=dict(scale=50,scene="main",voice=False,reduced=False,expression="auto"))
        if restored:
            docked = await frame()
            assert docked["docked"] and docked["w"]==32, docked
            await send("recall")
            found = await frame()
            assert not found["docked"] and found["visible"] and found["w"]==126, found
            return dict(restored=docked,found=found)
        await send("recall")
        initial = await frame()
        assert initial["visible"] and initial["w"]==126 and initial["h"]==176,initial
        await qa("menu")
        if not any(e["kind"]=="appAction" for e in events):
            await read("appAction")
        await qa("state")
        menu=next(e for e in events if e["kind"]=="qaMenu")
        assert [e["count"] for e in events if e["kind"]=="qaScenePopup"] == [3]
        assert all(menu[k] for k in ("nonactivating","fullScreenAuxiliary","allSpaces"))
        expected={"chat","center","settings","mute","dnd","active","memory","role","hide","close","quit",
                  "scene:auto","scene:main","scene:sleep",
                  "scale:25","scale:50","scale:75","scale:100"}
        assert expected==set(menu["items"]),menu
        assert [menu["items"]["scene:"+key] for key in ("auto","main","sleep")]==["自动","聊天立姿","躺床睡觉"]
        assert [e["action"] for e in events if e["kind"]=="appAction"]==["center"]
        assert (await qa("tap"))["chat"]
        composing=await qa("composing")
        assert composing["chat"] and composing["words"]==4 and not composing["sending"]
        assert not (await qa("escape"))["chat"]
        assert not any(e["kind"]=="desktopMessage" for e in events)
        assert (await qa("tap"))["words"]==4
        assert (await qa("send"))["sending"]
        messages=[e for e in events if e["kind"]=="desktopMessage"]
        assert len(messages)==1 and messages[0]["text"]=="测试中文"
        await send("desktopSent",request_id=messages[0]["request_id"])
        assert not (await qa("state"))["chat"]
        await qa("drag",dx=48,dy=24)
        moved = await frame()
        assert moved["x"]-initial["x"]==48 and moved["y"]-initial["y"]==-24,(initial,moved)
        await qa("drag",dx=50000,dy=0)
        docked = await frame()
        assert docked["docked"] and docked["w"]==32, docked
        return dict(initial=initial,menu=menu,popup=True,ime_precommit=0,ime_committed=1,escape=True,moved=moved,docked=docked)
    finally:
        proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(),3)
        except TimeoutError:
            proc.kill()
            await proc.wait()


if __name__ == "__main__":
    os.umask(0o077)
    out = Path(sys.argv[1]).resolve()
    out.mkdir(mode=0o700,parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        instrument(root)
        result = dict(instrumented=True,physical_events=False,first=asyncio.run(check(root)),
                      second=asyncio.run(check(root,True)))
        (out/"interaction.json").write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n")
        print(json.dumps(result,ensure_ascii=False))
