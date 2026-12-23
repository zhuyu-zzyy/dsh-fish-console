"""Verify only a new UUID QA install. Run using the app Runtime/bin/python3."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import time

from installed import wait_for
from recovery import Recovery
from windows import start, snapshots


class SceneRestore(Recovery):
    def run(self):
        runtime = self.app / "Contents/Resources/Runtime/bin"
        assert Path(sys.executable).resolve() == runtime / "python3"
        root, sd, pet = start(self.app, self.out, self.uid)
        self.verify(self.read())
        assert sd == self.sd and root == self.root and root.name.startswith("FishCheck-")
        snapshots(root, sd, pet, self.out, ["setup", "pet", "emotion"])
        self.menu("qaClose")
        os.environ.update(FISH_MAC_NATIVE=str(self.app/"Contents/Helpers/FishPet"), FISH_QA="1",
            FISH_PGBIN=str(runtime), FISH_HOME=str(root), FISH_NODE=str(runtime/"node"),
            FISH_LOGS=str(Path.home()/"Library/Logs"/self.name), FISH_APP_VERSION=self.read()["version"])
        import psycopg
        from psycopg.types.json import Json
        from macapp.profile import Profile, atomic
        from macapp.database import connection, verify_database
        p = Profile()
        assert p.qa and p.sockets == sd and p.options()["database_mode"] == "managed"
        def opts():
            return connection(p, p.options(), {})

        def expect(mode, scale):
            def visible():
                s = pet.request("status")
                v = s.get("view", {})
                return (v.get("mode") == mode and v.get("scene") == mode and s["scale"] == scale
                        and s["muted"] and s["connected"] and not s["metrics"]["playbacks"]
                        and not s["metrics"]["captions"] and v["expression"] == "auto")
            wait_for(visible, 25)
            self.verify(self.read())

        def capture(name):
            file = p.desktop / "preview.png"
            stamp = file.stat().st_mtime_ns
            time.sleep(.5)
            pet.request("studioSnapshot")
            wait_for(lambda: file.stat().st_mtime_ns > stamp and file.stat().st_size > 5000)
            shutil.copyfile(file, self.out / (name + ".png"))

        original_config = p.options()
        check = p.backups / "verify.fishconfig"
        for old, expression, scale in [("swing", "happy", 54), ("eat_rice", "content", 57)]:
            legacy = dict(scene=old, expression=expression, scale=scale, reduced=True,
                          auto_open=True, swing=84, eat_rice=36)
            atomic(check, {"format":1, "appearance":legacy})
            before = check.read_bytes()
            self.action("import")
            expect("main", scale)
            assert check.read_bytes() == before
            cache = json.loads((p.desktop/"appearance.json").read_bytes())
            assert cache["scene"] == "main" and cache["reduced"] and "swing" not in cache
            with psycopg.connect(**opts()) as db:
                verify_database(p, db)
                assert db.execute("select count(*) from messages").fetchone()[0] == 0
                values = db.execute("select options from fish_desktop_preferences").fetchone()[0]
                assert db.execute("update fish_desktop_preferences set options=%s, revision=revision+1",
                                  (Json(values | legacy),)).rowcount == 1
            archive = p.backups / self.action("backup")["file"]
            contents = archive.read_bytes()
            assert contents.startswith(b"FishDB01")
            (p.backups / "verify.fishdb").write_bytes(contents)
            previous = opts()["dbname"]
            restored = self.action("restore")
            assert restored["activated"] and opts()["dbname"] != previous
            assert contents == archive.read_bytes() == (p.backups / "verify.fishdb").read_bytes()
            expect("main", scale)
            with psycopg.connect(**opts()) as db:
                verify_database(p, db)
                assert db.execute("select options from fish_desktop_preferences").fetchone()[0] == values | legacy
            self.trace("legacy_verified", old=old, active="main", scale=scale, muted=True,
                       tables=restored["verified_tables"], archive_sha256=hashlib.sha256(contents).hexdigest())
        for mode, scale in [("main", 50), ("sleep", 50)]:
            atomic(check, {"format":1,"appearance":{"scene":mode, "scale":scale, "reduced":False}})
            self.action("import")
            expect(mode, scale)
            capture("app-" + mode)
        self.quit()
        self.launch()
        self.await_(lambda s: s.get("online") and s.get("connected"))
        expect("sleep", 50)
        pet.request("settings")
        capture("settings")
        pet.request("collapse")
        assert {k:v for k,v in p.options().items() if k!="managed_db"} == original_config
        self.trace("restart_verified", scale=50, muted=True, mode="sleep", replay=0)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("请启用断言")
    os.umask(0o077)
    qa = SceneRestore(Path(sys.argv[1]), Path(sys.argv[2]))
    try:
        qa.run()
        qa.trace("passed")
    finally:
        if (qa.root/"runtime/status.json").exists() and not qa.read().get("stopped"):
            qa.quit()
