"""Install an earlier build, remove the QA copy, upgrade, then relocate the read-only app."""
from lifecycle import Drills, start, probe, Path, subprocess, hashlib, os, sys, json
import plistlib


def fingerprint(app):
    assert not any(p.is_symlink() for p in app.rglob("*"))
    return {str(p.relative_to(app)):hashlib.sha256(p.read_bytes()).hexdigest()
            for p in app.rglob("*") if p.is_file()}


class Move(Drills):
    def copy(self, source, folder):
        assert source.name=="小肥鱼.app" and source.is_relative_to(Path(__file__).resolve().parents[3]/"dev/macos-acceptance")
        destination=self.out/folder/source.name
        destination.parent.mkdir()
        assert not destination.exists()
        subprocess.run(["/usr/bin/ditto",source,destination],check=True)
        assert fingerprint(destination)==fingerprint(source)
        self.app=destination
        return plistlib.loads((source/"Contents/Info.plist").read_bytes())["FishRelease"]

    def record_state(self,version,stage):
        status=self.await_(lambda s:s.get("online") and s.get("connected"))
        self.verify(status)
        assert status["version"]==version and status["scale"]==50 and status["muted"]
        assert status["dnd"] and status["schema"]=="0015_companion_cognition"
        item=self.out/stage
        item.mkdir()
        probe(self.app,self.name,item)
        self.trace(stage,version=version,pid=status["app_pid"],pet_s=status["pet_s"],ready_s=status["ready_s"])

    def run(self,previous):
        target=self.app
        old=self.copy(previous.resolve(),"旧安装 目录")
        start(self.app,self.out,self.uid)
        assert self.read()["version"]==old and not self.read()["dnd"]
        self.menu("dnd")
        self.await_(lambda s:s.get("dnd"))
        self.quit()
        def data():
            return tuple(hashlib.sha256((self.root/name).read_bytes()).hexdigest()
                         for name in ("config/local-identity.json","database/fish-owner.json","config/application.json"))
        before=data()
        retired=self.out/"移出的应用"/self.app.name
        retired.parent.mkdir()
        self.app.rename(retired)
        assert not self.app.exists() and before==data()
        self.trace("uninstalled_without_erasing_data",version=old)
        version=self.copy(target,"新版 只读")
        inventory=fingerprint(self.app)
        for f in [*self.app.rglob("*"),self.app]:
            f.chmod(f.stat().st_mode & ~0o222)
            assert not os.access(f,os.W_OK)
        self.launch()
        self.record_state(version,"upgrade")
        self.quit()
        assert before==data()
        moved=self.out/"已移动 测试"/self.app.name
        # Move the enclosing installation folder on this volume. The app stays unwritable throughout.
        self.app.parent.rename(moved.parent)
        assert not self.app.exists() and not os.access(moved,os.W_OK)
        self.app=moved
        self.launch()
        self.record_state(version,"relocated")
        self.quit()
        assert before==data() and inventory==fingerprint(self.app)
        subprocess.run(["/usr/bin/codesign","--verify","--strict","--deep",self.app],check=True)
        self.trace("passed",preserved=["instance","identity","configuration","mute","scale","dnd","signed_files"])


if __name__=="__main__":
    task=Move(Path(sys.argv[1]),Path(sys.argv[2]))
    try:
        task.run(Path(sys.argv[3]))
    finally:
        if (task.root/"runtime/status.json").exists() and not task.read().get("stopped"):
            task.quit()
