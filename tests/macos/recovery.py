"""Actual package, private databases, and approved QA-only fixed commands."""
import tempfile
import contextlib
from lifecycle import *


class Recovery(Drills):
    def action(self,name,expect=True):
        path=self.root/"runtime/maintenance.json"
        then=path.stat().st_mtime_ns if path.exists() else 0
        self.menu("qa"+name.capitalize())
        wait_for(lambda:path.stat().st_mtime_ns>then,35)
        result=json.loads(path.read_text())
        self.trace("maintenance",**result)
        assert result["action"]==name and result["ok"]==expect, result
        if name in {"restore","upgrade"}:
            self.await_(lambda s:s.get("online") and s.get("connected"),45)
        return result

    def run(self):
        os.umask(0o077)
        root,sd,w=start(self.app,self.out,self.uid)
        self.verify(self.read())
        snapshots(root,sd,w,self.out,["system"])
        self.menu("qaClose")
        runtime=self.app/"Contents/Resources/Runtime/bin"
        assert Path(sys.executable).resolve()==(runtime/"python3").resolve()
        os.environ.update(FISH_MAC_NATIVE=str(self.app/"Contents/Helpers/FishPet"),FISH_QA="1",
            FISH_PGBIN=str(runtime), FISH_HOME=str(root), FISH_NODE=str(runtime/"node"),
            FISH_LOGS=str(Path.home()/"Library/Logs"/self.name),FISH_APP_VERSION=self.read()["version"])
        import psycopg
        from psycopg import sql
        from macapp.profile import Profile,atomic
        from macapp.database import connection,verify_database,sqlalchemy_url,migrate,install_schema,provision
        from app.core.db import connect
        from app.service.chat import ChatService
        from app.schemas.chat import InboundMessage
        p=Profile()
        assert p.qa and p.sockets==sd
        def opts():return connection(p,p.options(),{})
        def count():
            with psycopg.connect(**opts()) as c:
                verify_database(p,c)
                return c.execute("SELECT count(*) FROM messages").fetchone()[0]
        def send_fixture(i):
            engine,sessions=connect(sqlalchemy_url(opts()))
            try:
                ChatService(sessions).receive(InboundMessage(bot_id="demo",kind="direct",conversation_key="fixture",
                    message_id=f"synthetic-{i}",sender_id="fixture",display_name="模拟样本",text="合成的备份安全校验",
                    reply_to="synthetic-1" if i>1 else None))
            finally:
                engine.dispose()
        assert count()==0
        send_fixture(1)
        saved=self.action("backup")
        archive=p.backups/saved["file"]
        assert archive.read_bytes()[:8]==b"FishDB01"
        assert "合成的备份".encode() not in archive.read_bytes()
        selected=p.backups/"verify.fishdb"
        raw=archive.read_bytes()
        selected.write_bytes(raw[:-1]+bytes([raw[-1]^128]))
        self.action("restore",False)
        assert count()==1
        selected.write_bytes(raw)
        previous=opts()["dbname"]
        recovered=self.action("restore")
        assert count()==1 and recovered["activated"] and previous!=opts()["dbname"]
        send_fixture(2)
        original=opts()["dbname"]
        old=self.action("restore")
        assert not old["activated"] and opts()["dbname"]==original and count()==2
        with psycopg.connect(**opts()) as c:
            assert c.execute("select reply_to from messages order by id desc limit 1").fetchone()[0]=="synthetic-1"
        self.trace("verified_integrity",tables=old["verified_tables"],messages=2,link_preserved=True)
        baseline=self.action("export")
        data=json.loads((p.backups/baseline["file"]).read_text())
        check=p.backups/"verify.fishconfig"
        assert "voice" not in data["appearance"] and set(data)=={"appearance","format"}
        atomic(check,{"format":1,"appearance":{"voice":True}})
        self.action("import",False)
        atomic(check,{"format":1,"appearance":{"scale":58,"auto_open":False}})
        self.action("import")
        self.await_(lambda s:s.get("scale")==58 and s.get("auto_open")==False and s.get("muted"))
        self.quit()
        self.launch()
        self.await_(lambda s:s.get("online") and not s["opened"])
        self.menu("qaShowPet")
        self.await_(lambda s:s.get("connected") and s["scale"]==58 and s["muted"])
        self.trace("appearance_restart",auto_open=False,scale=58)
        atomic(check,data)
        self.action("import")
        self.await_(lambda s:s.get("scale")==50 and s.get("auto_open") is True)
        assert self.action("upgrade")["target_schema"]=="0015_companion_cognition"
        # The older schema is prepared only on a brand new isolated clone.
        name="fish_mac_restore_"+uuid.uuid4().hex[:12]
        with psycopg.connect(**opts(),autocommit=True) as c:
            verify_database(p,c)
            c.execute(sql.SQL("create database {}").format(sql.Identifier(name)))
        engine,_=connect(sqlalchemy_url(opts()|{"dbname":name}))
        try:
            with engine.begin() as c:migrate(c,"0012_emotion_dialogue")
        finally:
            engine.dispose()
        self.quit()
        atomic(p.options_file,p.options()|{"managed_db":name})
        self.launch()
        self.await_(lambda s:s.get("retry_stopped") and not s.get("online"),65)
        self.trace("automatic_upgrade_refused")
        upgraded=self.action("upgrade")
        assert upgraded["activated"] and upgraded["source_schema"]=="0012_emotion_dialogue"
        assert upgraded["target_schema"]=="0015_companion_cognition"
        with psycopg.connect(**opts()|{"dbname":name}) as c:
            assert c.execute("select version_num from alembic_version").fetchone()[0]=="0012_emotion_dialogue"
        self.trace("upgraded_copy_source_untouched")
        self.quit()
        self.external(p,runtime)

    def external(self,p,runtime):
        import psycopg
        from macapp.profile import atomic
        from macapp.database import connection,install_schema,sqlalchemy_url,check_external,provision
        with tempfile.TemporaryDirectory(dir=p.root) as tmp:
            data=Path(tmp)/"isolated"
            env={"PATH":"/usr/bin:/bin","HOME":str(p.root),"LC_ALL":"C"}
            cfg={"format":1,"database_mode":"existing","db_port":29577,"db_user":"synthetic",
                "db_socket":str(p.sockets),"db_name":"fish_mac_compat"}
            opts=connection(p,cfg,{})
            subprocess.run([runtime/"initdb","-D",data,"-U","synthetic","--locale=C","-E","UTF8","--auth-host=reject",
                              "--auth-local=trust"],env=env,stdout=subprocess.DEVNULL,check=True)
            with (self.out/"external.log").open("wb") as log:
                proc=subprocess.Popen([runtime/"postgres","-D",data,"-p","29577","-k",p.sockets,
                                    "-c","listen_addresses="],env=env,stdout=log,stderr=log)
                def ready():
                    try:
                        with psycopg.connect(**(opts|{"dbname":"postgres"}),autocommit=True) as c:
                            assert Path(c.execute("show data_directory").fetchone()[0])==data
                            c.execute("CREATE DATABASE fish_mac_compat")
                        return True
                    except psycopg.OperationalError:return False
                try:
                    wait_for(ready)
                    try:check_external(p,cfg,{},allow_empty=True)
                    except ValueError:pass
                    else:raise AssertionError("QA 不能接管空库")
                    install_schema(sqlalchemy_url(opts),allow_empty=True)
                    assert check_external(p,cfg,{})=="0015_companion_cognition"
                    atomic(p.options_file,cfg)
                    self.launch()
                    online=self.await_(lambda s:s.get("online"))
                    self.trace("external_online",opened=online["opened"],auto_open=online["auto_open"])
                    assert online["auto_open"] is True
                    s=self.await_(lambda s:s.get("online") and s["connected"])
                    assert s["pg_pid"]==0 and s["guard_pid"]==0
                    try:provision(p,cfg,{})
                    except RuntimeError as err:assert "使用" in str(err)
                    else:raise AssertionError("secondary service lease")
                    self.trace("external_lease_conflict_blocked")
                    backup=self.action("backup")
                    self.quit()
                    tool=Path(__file__).resolve().parents[2]/"packaging/macos/unpack_backup.py"
                    dest=Path(tmp)/"archived"
                    subprocess.run([runtime/"python3","-IB",tool,p.config/"local-identity.json",p.backups/backup["file"],
                                    dest,"--origin","existing"],env=env,check=True)
                    with psycopg.connect(**opts,autocommit=True) as db:
                        db.execute("create database fish_mac_verified")
                    subprocess.run([runtime/"pg_restore","--no-owner","--no-acl","--single-transaction","-L",dest/"restore.list",
                        "-h",p.sockets,"-p","29577","-U","synthetic","-d","fish_mac_verified",dest/"recover.pg"],env=env,check=True)
                    from macapp.recovery import signatures
                    with psycopg.connect(**(opts|{"dbname":"fish_mac_verified"})) as c:
                        assert signatures(c)==json.loads((dest/"index.json").read_text())
                    self.trace("external_offline_clone_verified")
                    assert proc.poll() is None and check_external(p,cfg,{})=="0015_companion_cognition"
                    self.trace("external_compatible_not_stopped")
                finally:
                    if proc.poll() is None:
                        proc.send_signal(signal.SIGINT)
                        proc.wait(timeout=30)

if __name__=="__main__":
    d=Recovery(Path(sys.argv[1]),Path(sys.argv[2]))
    try:
        d.run()
        d.trace("passed")
    finally:
        if (d.root/"runtime/status.json").exists() and not d.read().get("stopped"):
            d.quit()
