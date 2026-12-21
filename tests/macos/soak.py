#!/usr/bin/env python3
"""Local, one-shot macOS soak. Run 'start' on an installed acceptance copy only."""
import argparse
import contextlib
import ctypes
from datetime import datetime, timedelta
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import plistlib
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import traceback
import uuid

HERE = Path(__file__).resolve().parent
ACCEPTANCE = HERE.parents[2] / "dev/macos-acceptance"
GUI = f"gui/{os.getuid()}"
HALT = False


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def read(path):
    return json.loads(path.read_bytes())


def write(path, obj):
    tmp=path.with_suffix(".part")
    with tmp.open("w") as f:
        json.dump(obj,f,ensure_ascii=False,indent=2)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


def append(path, **obj):
    with path.open("a") as f:
        f.write(json.dumps(dict(at=iso(),**obj),ensure_ascii=False,separators=(",",":"))+"\n")
        f.flush()
        os.fsync(f.fileno())


def records(path):
    if path.exists():
        with path.open() as f:
            for line in f:
                yield json.loads(line)


def private(path):
    s=path.lstat()
    require(stat.S_ISDIR(s.st_mode) and s.st_uid==os.getuid() and not s.st_mode & 0o077,"目录不属于本用户或权限过宽")


def qa_dirs(token):
    require(str(uuid.UUID(token)).upper()==token,"隔离编号错误")
    name="FishCheck-"+token
    places=[Path.home()/"Library"/base/name for base in ("Application Support","Logs","Caches")]
    digest=sha256(os.fsencode(places[0])).hexdigest()[:14]
    return [*places,Path(f"/private/tmp/fish-mac-{os.getuid()}-{digest}")]


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def fingerprint(app):
    require(app.name=="小肥鱼.app" and app.is_relative_to(ACCEPTANCE),"只能运行独立安装验收目录中的应用")
    subprocess.run(["/usr/bin/codesign","--verify","--strict","--deep",app],check=True,timeout=60)
    result=sha256()
    for p in sorted(app.rglob("*")):
        require(not p.is_symlink(),"应用内发现链接")
        if p.is_file():
            result.update(f"{digest(p)}  {p.relative_to(app)}\n".encode())
    return result.hexdigest()


def python_path(app):
    return app/"Contents/Resources/Runtime/bin/python3"


def launch(opts):
    app=opts.app.resolve()
    dest=opts.run.resolve()
    require(dest.is_relative_to(ACCEPTANCE) and not dest.is_relative_to(app),"证据目录必须位于 macos-acceptance 下且不在应用内")
    version=plistlib.loads((app/"Contents/Info.plist").read_bytes())["FishRelease"]
    expected = json.loads((HERE.parents[1] / "package.json").read_text())["version"]
    require(version == expected, "长测应用版本与当前工作区不一致")
    bundle=fingerprint(app)
    manifest=opts.manifest or app.parent/"app.sha256"
    require(digest(manifest)==bundle,"安装副本与发布清单不一致")
    token=str(uuid.uuid4()).upper()
    label="local.fish.companion.soak."+token.lower()
    dest.mkdir(mode=0o700,parents=True,exist_ok=False)
    private(dest)
    scripts={n:digest(HERE/n) for n in ("soak.py","soak_load.py","installed.py")}
    plan=dict(app=str(app),version=version,manifest_sha256=bundle,uuid=token,label=label,
              submitted=iso(),rehearsal=opts.rehearsal,period=20 if opts.rehearsal else 60,
              cycles=6 if opts.rehearsal else 1440,submissions=12,harness=scripts)
    write(dest/"plan.json",plan)
    write(dest/"progress.json",dict(stage="queued",at=iso(),done=0,total=plan["cycles"]))
    job=dict(Label=label,ProgramArguments=[str(python_path(app)),"-IBu",str(HERE/"soak.py"),"_run",str(dest)],
             RunAtLoad=True,LaunchOnlyOnce=True,KeepAlive=False,ExitTimeOut=90,WorkingDirectory=str(dest),
             StandardOutPath=str(dest/"harness.log"),StandardErrorPath=str(dest/"stderr.log"),
             EnvironmentVariables={"LANG":"en_US.UTF-8","PATH":"/usr/bin:/bin:/usr/sbin:/sbin"})
    path=dest/"job.plist"
    path.write_bytes(plistlib.dumps(job))
    subprocess.run(["/bin/launchctl","bootstrap",GUI,path],check=True,timeout=30)
    print(json.dumps(plan,ensure_ascii=False,indent=2))


def wait_for(fn, timeout=35):
    deadline=time.monotonic()+timeout
    while time.monotonic()<deadline:
        try:
            value=fn()
            if value:
                return value
        except (KeyError,OSError,ValueError,subprocess.CalledProcessError):
            pass
        time.sleep(.2)
    raise TimeoutError("未在期限内恢复指定状态")


def fd_count(pid):
    # libproc PROC_PIDLISTFDS. proc_fdinfo contains two 32-bit fields.
    proc=ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidinfo
    data=ctypes.create_string_buffer(4096*8)
    size=proc(pid,1,0,data,len(data))
    require(0<size<len(data) and size%8==0,"无法准确统计文件描述符")
    return size//8


def processes(app, ids):
    # Narrow the ps and network queries to the exact verified PIDs.
    args=",".join(str(i) for i in ids.values())
    output=subprocess.check_output(["/bin/ps","-ww","-p",args,"-o","pid=,ppid=,rss=,%cpu=,comm="],text=True,timeout=8)
    names={v:k for k,v in ids.items()}
    require(len(names)==len(ids) and min(names)>1,"进程编号异常")
    children={"supervisor":"app","host":"supervisor","backend":"supervisor","pg":"supervisor","pet":"host"}
    if "guard" in ids:
        children.update(pg="guard",guard="supervisor")
    if "load_guard" in ids:
        children.update(load_pg="load_guard")
    rows={}
    for line in output.splitlines():
        pid,parent,rss,cpu,path=line.split(None,4)
        name=names[int(pid)]
        expected={"app":"MacOS/FishCompanion","pet":"Helpers/FishPet",
                  "pg":"Resources/Runtime/bin/postgres","load_pg":"Resources/Runtime/bin/postgres"}
        require(path==str(app/"Contents"/expected.get(name,"Resources/Runtime/bin/python3")),"进程可执行文件不符")
        if name in children:
            require(int(parent)==ids[children[name]],"进程父子关系不符")
        if name in ("load","load_guard") or (name=="load_pg" and "load_guard" not in ids):
            require(int(parent)==os.getpid(),"合成负载归属异常")
        if name in ("guard","load_guard"):
            command=subprocess.check_output(["/bin/ps","-ww","-p",pid,"-o","args="],text=True,timeout=5)
            require(str(app/"Contents/Resources/Core/backend/macapp/pg_guard.py")+" " in command,
                    "数据库监护程序路径不符")
        rows[name]=dict(pid=int(pid),ppid=int(parent),rss_kib=int(rss),cpu=float(cpu),fds=fd_count(int(pid)))
    require(set(names.values())==set(rows),"进程缺失")
    return rows


def sockets(ids):
    selection=",".join(str(i) for i in ids.values())
    lsof=subprocess.run(["/usr/sbin/lsof","-nP","-a","-i","-p",selection,"-Fpn"],capture_output=True,text=True,timeout=8)
    require(lsof.returncode==0,"无法检查本次进程的网络连接")
    endpoints=[line[1:] for line in lsof.stdout.splitlines() if line.startswith("n")]
    require(bool(endpoints) and all(all(part.startswith("127.0.0.1:") for part in item.split("->"))
                                   for item in endpoints),"发现非回环连接或缺少本地监听")
    return len(endpoints)


def db_stats(socket_dir, directory, pid):
    import psycopg
    from macapp.database import PORT, USER
    require(int((directory/"postmaster.pid").read_text().split()[0])==pid,"数据库归属不符")
    with psycopg.connect(host=str(socket_dir),user=USER,dbname="fish_mac",port=PORT,connect_timeout=3,
                          options="-c default_transaction_read_only=on -c statement_timeout=4000") as db:
        root,addr,clients,stalled,size=db.execute("""
          select current_setting('data_directory'),current_setting('listen_addresses'),
            count(*) filter(where backend_type='client backend' and pid<>pg_backend_pid()),
            count(*) filter(where state='idle in transaction'),pg_database_size(current_database())
            from pg_stat_activity
        """).fetchone()
    require(Path(root)==directory and not addr,"数据库监听状态异常")
    return dict(clients=clients,idle_transaction=stalled,bytes=size)


class Installed:
    def __init__(self,plan,out):
        import installed
        self.api=installed
        self.plan,self.out=plan,out
        self.app=Path(plan["app"])
        self.root,self.logs,self.cache,self.sd=qa_dirs(plan["uuid"])
        self.launches=False
        self.ids={}

    def current(self):
        return self.api.state(self.root)

    def verify(self,s):
        private(self.root)
        private(self.sd)
        require(s["online"] and s["version"]==self.plan["version"] and s["qq_state"]=="未配置"
                and s["kimi_last"]=="未调用" and s["schema"]=="0015_companion_cognition"
                and s["port"]>1024 and s["port"] not in {18764,18801},"正式通道或环境隔离异常")
        ids=dict(app=s["app_pid"],supervisor=s["supervisor_pid"],backend=s["backend_pid"],pg=s["pg_pid"],
                 host=s["host_pid"],pet=s["pid"])
        if (self.app/"Contents/Resources/Core/backend/macapp/pg_guard.py").is_file():
            ids["guard"]=int(subprocess.check_output(["/bin/ps","-p",str(ids["pg"]),"-o","ppid="],timeout=5))
        status=self.window.request("status")
        require(status["pid"]==ids["pet"] and status["host_pid"]==ids["host"] and status["scale"]==50 and
                status["muted"] and status["local_only"] and status["metrics"]["playbacks"]==0,"桌宠身份或默认偏好异常")
        rows=processes(self.app,ids)
        app_cmd=subprocess.check_output(["/bin/ps","-ww","-p",str(ids["app"]),"-o","args="],text=True,timeout=5)
        require(app_cmd.strip()==str(self.app/"Contents/MacOS/FishCompanion")+" --verify-mac "+self.plan["uuid"],
                "本次应用进程未使用独立的验收编号")
        if self.ids:
            require(all(self.ids[n]==ids[n] for n in ("app","supervisor","pg")),"应用实例发生变化")
        return ids,rows

    def start(self):
        require(not any(os.path.lexists(p) for p in (self.root,self.logs,self.cache,self.sd)),"不能复用已有验收目录")
        self.launches=True
        subprocess.run(["/usr/bin/open","-n","-g",self.app,"--args","--verify-mac",self.plan["uuid"]],check=True,timeout=20)
        initial=wait_for(lambda:(s if (s:=self.current()).get("online") and s.get("connected") else None),70)
        root,sd,self.window=self.api.setup(self.app,self.root.name)
        require(root==self.root and sd==self.sd,"配置归属不匹配")
        self.ids,rows=self.verify(initial)
        self.build=initial["build"]
        append(self.out/"events.jsonl",event="installed_ready",build=self.build,version=initial["version"],
               processes=rows,port=initial["port"],pet_s=initial["pet_s"],ready_s=initial["ready_s"])
        # Renderer-only exit outside the manager's normal close path. It should
        # restore the wanted window. Hide immediately after this one startup test.
        old=self.ids
        began=time.monotonic()
        self.window.request("close")
        new=wait_for(lambda:(s if (s:=self.current()).get("connected") and
                           s.get("pid")!=old["pet"] and s.get("host_pid")!=old["host"] else None))
        self.ids,rows=self.verify(new)
        require(old["backend"]==self.ids["backend"],"桌宠恢复错误地重启了后台")
        self.api.menu(root,sd,"hide")
        wait_for(lambda:not self.current()["visible"] and not self.window.status()["visible"])
        append(self.out/"events.jsonl",event="pet_recovered_and_hidden",seconds=round(time.monotonic()-began,2),processes=rows)

    def restart_backend(self):
        s=self.current()
        ids,rows=self.verify(s)
        require(self.ids==ids and not s["visible"],"后台归属或桌宠状态变化")
        # Signal only a verified child of this exact QA manager, never the
        # application, global services, or a process selected by name or port.
        old=ids["backend"]
        command=subprocess.check_output(["/bin/ps","-ww","-p",str(old),"-o","ppid=,args="],text=True)
        require(int(command.split()[0])==ids["supervisor"] and " -m macapp.service " in command,
                "目标进程不属于本次隔离后台")
        began=time.monotonic()
        append(self.out/"events.jsonl",event="planned_backend_exit",pid=old)
        os.kill(old,signal.SIGTERM)
        s=wait_for(lambda:(s if (s:=self.current()).get("online") and s.get("backend_pid") not in (0,old) else None),45)
        self.ids,rows=self.verify(s)
        require(all(self.ids[k]==ids[k] for k in ids if k!="backend") and not s["visible"],"后台恢复干扰了桌宠或其他进程")
        append(self.out/"events.jsonl",event="backend_recovered",old=old,new=self.ids["backend"],
               seconds=round(time.monotonic()-began,2),processes=rows)

    def sample(self,extra):
        s=self.current()
        ids,_=self.verify(s)
        require(ids==self.ids and s["build"]==self.build and not s["visible"],"安装实例意外重启或显示")
        combined={**ids,**extra}
        rows=processes(self.app,combined)
        children=subprocess.check_output(["/bin/ps","-axo","pid=,ppid="],text=True,timeout=8)
        pairs=[tuple(map(int,line.split())) for line in children.splitlines()]
        group=set(combined.values())
        while True:
            more={pid for pid,parent in pairs if parent in group}-group
            if not more: break
            group.update(more)
        logs={p.name:p.stat().st_size for p in [*self.logs.glob("*.log*"),*self.root.glob("desktop/*.log*")]
              if p.is_file() and not p.is_symlink()}
        return dict(processes=rows,tree_processes=len(group),loopback_endpoints=sockets(combined),
                    installed_db=db_stats(self.sd,self.root/"database",ids["pg"]),log_bytes=logs)

    def shutdown(self):
        if not self.launches:
            return
        s=self.current()
        if not s.get("stopped"):
            require(self.ids and s["app_pid"]==self.ids["app"] and s["supervisor_pid"]==self.ids["supervisor"],
                    "未验证归属，保留隔离实例供诊断")
            processes(self.app,{k:self.ids[k] for k in ("app","supervisor")})
            self.api.menu(self.root,self.sd,"quit")
            wait_for(lambda:self.current().get("stopped"),50)
        def gone():
            left=subprocess.run(["/bin/ps","-p",",".join(str(i) for i in self.ids.values()),"-o","pid="],
                                capture_output=True,text=True,timeout=5)
            return left.returncode==1 and not left.stdout.strip() and not (self.root/"database/postmaster.pid").exists()
        try:
            wait_for(gone,20)
        except TimeoutError:
            append(self.out/"events.jsonl",event="exit_timeout",expected_pids=self.ids)
            raise
        require(self.root.name=="FishCheck-"+self.plan["uuid"],"隔离实例目录不匹配")
        # Capture diagnostic fingerprints and exception counts, not raw log text.
        audit={}
        for log in [*self.logs.glob("*.log*"),*self.root.glob("desktop/*.log*")]:
            if log.is_file() and not log.is_symlink():
                lines=log.read_bytes().splitlines()
                audit[log.name]=dict(sha256=digest(log),lines=len(lines),bytes=log.stat().st_size,
                    error_lines=sum(bool(re.search(rb"ERROR|PANIC|Traceback",line)) for line in lines))
        write(self.out/"qa-logs.json",audit)
        for folder in (self.root,self.logs,self.cache,self.sd):
            if folder.exists():
                private(folder)
                shutil.rmtree(folder)
        append(self.out/"events.jsonl",event="qa_instance_closed")


class Traffic:
    """Only the QA sidecar has a mock model, fake transport and synthetic records."""
    def __init__(self,app,out):
        self.app,self.out=app,out
        self.proc=self.cluster=None
        self.env={k:os.environ[k] for k in ("HOME","LANG","PATH","USER","TMPDIR") if k in os.environ}
        self.env.update(FISH_PGBIN=str(python_path(app).parent),FISH_QA="1",FISH_APP_VERSION="isolated")

    def create(self):
        from macapp.profile import Profile
        from macapp.database import Cluster, connection, install_schema, sqlalchemy_url
        path=Path(tempfile.mkdtemp(dir="/private/tmp",prefix="fish-mac-soak-"))
        self.env.update(FISH_HOME=str(path),FISH_LOGS=str(path/"logs"),FISH_MAC_DESKTOP=str(path/"desktop"))
        prior=dict(os.environ)
        try:
            os.environ.update(self.env)
            self.p=Profile()
            self.p.initialize()
            opts=connection(self.p,self.p.options(),{})
            self.cluster=Cluster(self.p,opts)
            self.cluster.start()
            require(self.cluster.owned and install_schema(sqlalchemy_url(opts),allow_empty=True),"合成负载数据库非独占空库")
        finally:
            os.environ.clear()
            os.environ.update(prior)

    def ids(self):
        group=dict(load=self.proc.pid,load_pg=self.cluster.proc.pid)
        guard=getattr(self.cluster.proc,"guard",None)
        if guard is not None:
            group["load_guard"]=guard.pid
        return group

    def response(self):
        require(select.select([self.proc.stdout],[],[],55)[0],"合成负载超时")
        row=self.proc.stdout.readline()
        require(row,"负载进程退出，检查 load.log")
        return json.loads(row)

    def start(self,build):
        require(digest(HERE/"soak_load.py")==read(self.out/"plan.json")["harness"]["soak_load.py"],
                "负载脚本已改变，拒绝在重启时载入另一版代码")
        with (self.out/"load.log").open("ab") as log:
            self.proc=subprocess.Popen([python_path(self.app),"-IBu",HERE/"soak_load.py"],cwd=self.p.root,env=self.env,
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=log,text=True)
        hello=self.response()
        require(hello["pid"]==self.proc.pid and hello["build"]==build,"负载程序与安装版指纹不匹配")
        append(self.out/"events.jsonl",event="load_ready",worker=self.proc.pid,pg=self.cluster.proc.pid,build=build)

    def ask(self,op,**kwargs):
        self.proc.stdin.write(json.dumps(dict(op=op,**kwargs))+"\n")
        self.proc.stdin.flush()
        answer=self.response()
        require(answer["network"]["ip_attempts"]==0,"合成负载尝试外发")
        return answer

    def close(self):
        if self.proc and self.proc.poll() is None:
            self.proc.stdin.close()
            try:
                self.proc.wait(12)
            except subprocess.TimeoutExpired:
                self.proc.terminate()
                self.proc.wait(8)
            self.proc.stdout.close()
            require(self.proc.returncode==0,"合成进程未正常停止")
        self.proc=None

    def shutdown(self):
        try:
            self.close()
        finally:
            if self.cluster:
                self.cluster.stop()
                if not (self.p.root/"database/postmaster.pid").exists():
                    private(self.p.root)
                    require(self.p.root.parent==Path("/private/tmp") and self.p.root.name.startswith("fish-mac-soak-"),
                            "合成目录错误")
                    shutil.rmtree(self.p.root)
                    with contextlib.suppress(OSError):
                        self.p.sockets.rmdir()


def percentile(numbers):
    if not numbers:
        return {}
    data=sorted(numbers)
    return {str(p):data[math.ceil(p*len(data)/100)-1] for p in (50,95,99,100)}


def trends(rows):
    if not rows:
        return {}

    def series(values):
        return dict(first=values[0],last=values[-1],peak=max(values),delta=round(values[-1]-values[0],3))

    return dict(samples=len(rows),
        roles={name:{field:series([r["processes"][name][field] for r in rows]) for field in ("rss_kib","cpu","fds")}
               for name in rows[0]["processes"]},
        processes=series([r["tree_processes"] for r in rows]),
        installed_db_connections=series([r["installed_db"]["clients"] for r in rows]),
        load_db_connections=series([r["load_db"]["clients"] for r in rows]),
        logs=series([sum(r["log_bytes"].values()) for r in rows]))


def chart(rows,path):
    if not rows:
        return
    labels={"rss_kib":"常驻内存 KiB","fds":"打开的文件描述符","cpu":"CPU %"}
    palette=("#185f55","#1763bc","#9457bc","#c96a26","#c3345d","#486973","#174422","#297a9a","#933b1f","#745722")
    roles=list(rows[0]["processes"])
    contents=['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 940 680">',
              '<rect width="940" height="680" fill="white"/>',
              '<g font-size="14" font-family="system-ui" fill="#132f2a">']
    for j,(role,color) in enumerate(zip(roles,palette)):
        contents.append(f'<text x="{20+j*91}" y="24" fill="{color}">{role}</text>')
    for i,(metric,title) in enumerate(labels.items()):
        y=70+195*i
        peak=max(1,max(p[metric] for r in rows for p in r["processes"].values()))
        contents.append(f'<text x="22" y="{y-8}">{title} · 峰值 {peak}</text>')
        contents.append(f'<rect x="24" y="{y}" width="892" height="146" fill="#eef4f6"/>')
        for phase in ("before","after"):
            part=[r for r in rows if r["phase"]==phase]
            if not part: continue
            x=lambda r:24+892*(r["cycle"]-1)/max(1,len(rows)-1)
            if phase=="after":
                split=x(part[0])
                contents.append(f'<path stroke="#586570" stroke-dasharray="4 3" d="M {split} {y} v146"/>')
            for role,color in zip(roles,palette):
                points=" ".join(f'{x(r):.1f},{y+146-146*r["processes"][role][metric]/peak:.1f}' for r in part)
                contents.append(f'<polyline points="{points}" fill="none" stroke="{color}" stroke-width="1.6"/>')
    contents.append(f'<text x="24" y="651">批次 1 至 {len(rows)} · 虚线为计划重启，两段分别统计</text></g></svg>')
    path.write_text("\n".join(contents))


def report(out,plan,progress):
    samples=list(records(out/"samples.jsonl"))
    events=list(records(out/"events.jsonl"))
    retries=[r for r in events if r["event"]=="waiting_resumed"]
    all_work=[r["load"] for r in samples]
    entries=[item for b in all_work for item in b["result"]["items"]]
    last=all_work[-1]["checks"] if all_work else {}
    info=dict(**progress,as_of=iso(),
        regular_submissions=len(entries),duplicates=sum(i["duplicate"] for i in entries),
        unique_inputs=len({i["message"] for i in entries}),unique_runs=len({i["run"] for i in entries}),
        mock_passive_sends=sum(r["mock_posts"] for r in all_work),
        mock_generations=sum(r["mock_generations"] for r in all_work),
        mock_estimates=sum(r["mock_estimates"] for r in all_work),
        history_inputs=sum(r["history_inputs"] for r in all_work),
        extra_replay_submissions=sum(len(r["load"]["result"]["items"]) for r in retries),
        extra_replay_posts=sum(r["load"]["result"]["replay_posts"] for r in retries),
        final_checks=last, ingress_ms=percentile([s["ms"] for s in entries]),
        work_ms=percentile([r["work_ms"] for r in all_work]),
        **{phase:trends([r for r in samples if r["phase"]==phase]) for phase in ("before","after")})
    write(out/"summary.json",info)
    chart(samples,out/"resources.svg")
    if info["stage"]=="completed":
        title="24 小时采样已完成，需复核趋势"
    elif info["stage"]=="rehearsed":
        title="仅为短程预演，不能计作 24 小时验收"
    else:
        title="未完成 24 小时验收"
    text=[f'# {plan["version"]} 稳定性记录', "", f'**{title}**', "",
          f'进度 {progress["done"]} / {plan["cycles"]} 批，阶段 `{progress["stage"]}`。采样开始 {progress.get("started","待启动")}，截至 {info["as_of"]}。',
          "", "安装副本通过独立 QA 身份启动，桌宠恢复检查后隐藏。另一独立临时库使用同包 Runtime 和合成消息，模型与 QQ 均为内存模拟传输。没有向正式服务注入消息，未切断系统网络。",
          "", f'常规提交 {len(entries)} 次，重复输入 {info["duplicates"]} 次，唯一入站 {info["unique_inputs"]} 条，唯一 Run {info["unique_runs"]} 次，模拟被动投递 {info["mock_passive_sends"]} 次。',
          f'常规批次模拟生成 {info["mock_generations"]} 次，模拟估算 {info["mock_estimates"]} 次，含同一作用域历史的生成 {info["history_inputs"]} 次。',
          f'额外重放 {info["extra_replay_submissions"]} 次，重放引起的投递 {info["extra_replay_posts"]} 次。故障探针、试问和引用回复单独计数，详见 events.jsonl。',
          "",f'入站延时毫秒，P50 / P95 / P99 / 最大值为 {list(info["ingress_ms"].values())}。整批业务耗时为 {list(info["work_ms"].values())}。',
          "",f'最近批次数据库校验 `{json.dumps(last,ensure_ascii=False)}`。预置的 1 条投递回执丢失应持续保留为 unknown。',
          "", "## 进程资源", "", "以下统计仅覆盖所列核心进程。进程树数量另含数据库子进程，未归属的系统 WebKit 辅助进程不计入。重启前后分段，内存变化不可相互抵消。"]
    for phase,label in (("before","重启前"),("after","重启后")):
        data=info[phase]
        if not data: continue
        text.extend(["",f'### {label} · {data["samples"]} 个样本',"","|进程|RSS 初值 / 末值 / 峰值 KiB|CPU 峰值 %|FD 初值 / 末值 / 峰值|","|---|---|---|---|"])
        group=lambda d:" / ".join(str(d[k]) for k in ("first","last","peak"))
        for role,r in data["roles"].items():
            text.append(f'|{role}|{group(r["rss_kib"])}|{r["cpu"]["peak"]}|{group(r["fds"])}|')
        text.append(f'\n进程树数量 {group(data["processes"])}，安装实例数据库连接 {group(data["installed_db_connections"])}，负载库连接 {group(data["load_db_connections"])}，本机日志字节 {group(data["logs"])}。')
    if samples:
        text.extend(["","![资源变化](resources.svg)"])
    text.extend(["","## 事件与边界",""]+[f'- {r["at"]} · {r["event"]}'+
                 (f'，用时 {r["seconds"]} 秒' if "seconds" in r else "") for r in events])
    text.extend(["","每次样本检查本次进程的 IP 套接字，仅允许回环。合成进程额外拦截 Python 网络与子进程请求。瞬时套接字采样不能替代全量抓包。真实 QQ、真实 Kimi、物理锁屏、睡眠和其他用户账户不在本轮验证内。"])
    markdown=out/"report.md"
    temp=out/"report.tmp"
    temp.write_text("\n".join(text)+"\n")
    temp.replace(markdown)


class Stopped(Exception):
    pass


def cancel(*_):
    global HALT
    HALT=True


def check_stop(out):
    if HALT or (out/"STOP").exists():
        raise Stopped()


def wait_time(out,when):
    while True:
        check_stop(out)
        left=when-time.monotonic()
        if left<=0: return
        time.sleep(min(left,.5))


def validate_batch(load,n,after):
    checks=load["checks"]
    require(load["mock_posts"]==load["mock_generations"]==6 and
            sorted(load["sent"])==[f"cycle-{n}-{j}" for j in range(6)],"投递数量异常")
    require(checks["runs"]==6*n+2+after and checks["accepted"]==6*n+after,"重试或重复投递")
    require(checks["scheduled"]==({"answered":1} if after else {"waiting":1}),"等待状态错误")
    require(len(load["result"]["items"])==12 and load["history_inputs"]>0,"常规负载异常")


def execute(plan,out,progress):
    app=Path(plan["app"])
    require(sys.flags.isolated and sys.flags.optimize==0 and Path(sys.executable)==python_path(app),"仅允许包内隔离解释器")
    require(all(digest(HERE/n)==h for n,h in plan["harness"].items()),"验收脚本变动")
    require(fingerprint(app)==plan["manifest_sha256"],"安装副本已变化")
    sys.path[:0]=[str(HERE),str(app/"Contents/Resources/Core/backend")]
    target=Installed(plan,out)
    load=Traffic(app,out)
    period=plan["period"]
    cycles=plan["cycles"]
    awake=subprocess.Popen(["/usr/bin/caffeinate","-i","-w",str(os.getpid())])
    progress.update(stage="starting",pid=os.getpid(),caffeinate_pid=awake.pid,at=iso())
    write(out/"progress.json",progress)
    try:
        check_stop(out)
        target.start()
        check_stop(out)
        load.create()
        load.start(target.build)
        preflight=load.ask("seed")
        require(preflight["sent"]==["greeting","wire-gap"] and preflight["checks"]["scheduled"]=={"waiting":1},
                "合成等待准备失败")
        append(out/"events.jsonl",event="seeded_wait_and_lost_receipt",load=preflight)
        check_stop(out)
        started=time.monotonic()
        walls=time.time()
        eta=datetime.now().astimezone()+timedelta(seconds=period*cycles)
        progress.update(stage="sampling",started=iso(),expected=eta.isoformat(timespec="seconds"),
                        uuid=plan["uuid"],build=target.build,interruptions=0,at=iso())
        write(out/"progress.json",progress)
        last=None
        for n in range(1,cycles+1):
            due=started+period*(n-1)
            wait_time(out,due)
            lag=time.monotonic()-due
            delta=time.time()-walls-(time.monotonic()-started)
            if lag>=period or abs(delta)>period:
                append(out/"events.jsonl",event="sampling_gap",lag=round(lag,3),clock_delta=round(delta,3))
                progress["interruptions"]+=1
                raise RuntimeError("休眠或采样超时，禁止用补跑代替连续运行")
            if n==cycles//2+1:
                progress.update(stage="restarting",at=iso())
                write(out/"progress.json",progress)
                target.restart_backend()
                load.close()
                load.start(target.build)
                replay=load.ask("resume",cycle=n-1,**preflight["result"])
                identity=lambda r:[(i["key"],i["message"],i["run"]) for i in r["result"]["items"]]
                require(identity(last)==identity(replay) and replay["sent"]==["owner-answer"]
                        and replay["result"]["restored"]==preflight["result"]["task"],"重启重放或等待恢复异常")
                append(out/"events.jsonl",event="waiting_resumed",load=replay)
            check_stop(out)
            require(awake.poll() is None,"防空闲睡眠进程已退出")
            last=load.ask("batch",cycle=n)
            after=n>cycles//2
            validate_batch(last,n,after)
            point=target.sample(load.ids())
            db=db_stats(load.p.sockets,load.cluster.data,load.cluster.proc.pid)
            append(out/"samples.jsonl",cycle=n,phase="after" if after else "before",elapsed=round(time.monotonic()-started,3),
                   lag=round(lag,3),clock_delta=round(delta,3),load_db=db,load=last,**point)
            progress.update(stage="sampling",at=iso(),done=n,restarted=after,latest=last["checks"],
                            elapsed_s=round(time.monotonic()-started,2))
            write(out/"progress.json",progress)
            if n in (1,cycles//2+1,cycles) or n%60==0:
                report(out,plan,progress)
        wait_time(out,started+cycles*period)
        elapsed=time.monotonic()-started
        require(elapsed>=cycles*period and elapsed<(cycles+1)*period and
                abs(time.time()-walls-elapsed)<period and awake.poll() is None,"长测结束时间异常")
        end=target.sample(load.ids())
        require(fingerprint(app)==plan["manifest_sha256"],"结束时应用版本变化")
        append(out/"events.jsonl",event="sampling_finished",seconds=round(elapsed,2),**end)
        progress.update(elapsed_s=round(elapsed,2))
    finally:
        progress.update(stage="cleanup",at=iso())
        write(out/"progress.json",progress)
        try:
            load.shutdown()
        finally:
            try:
                target.shutdown()
            finally:
                if awake.poll() is None:
                    awake.terminate()
                    awake.wait(5)


def supervise(out,plan):
    signal.signal(signal.SIGTERM,cancel)
    signal.signal(signal.SIGINT,cancel)
    progress=read(out/"progress.json")
    require(progress["stage"]=="queued" and not (out/"began").exists(),"不可重用已启动的任务")
    (out/"began").touch(exist_ok=False)
    try:
        execute(plan,out,progress)
        progress["stage"]="rehearsed" if plan["rehearsal"] else "completed"
    except Stopped:
        progress["stage"]="stopped"
        append(out/"events.jsonl",event="stop_requested")
    except Exception as e:
        progress.update(stage="failed",error=type(e).__name__)
        append(out/"events.jsonl",event="failed",error=type(e).__name__)
        traceback.print_exc()
    finally:
        progress.update(at=iso(),ended=iso())
        write(out/"progress.json",progress)
        try:
            report(out,plan,progress)
        finally:
            # Last act of this one-shot GUI job. No persistent login item.
            os.execv("/bin/launchctl",["launchctl","bootout",GUI+"/"+plan["label"]])


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command",choices=("start","status","stop","_run"))
    parser.add_argument("run",type=Path,nargs="+")
    parser.add_argument("--manifest",type=Path)
    parser.add_argument("--rehearsal",action="store_true")
    opt=parser.parse_args()
    require(not sys.flags.optimize,"禁止跳过断言")
    if opt.command=="start":
        require(len(opt.run)==2,"start 需要已安装应用和新证据目录")
        opt.app,opt.run=opt.run
        return launch(opt)
    require(len(opt.run)==1,"需要一个既有证据目录")
    out=opt.run[0].resolve()
    require(out.is_relative_to(ACCEPTANCE),"证据目录越界")
    private(out)
    plan=read(out/"plan.json")
    require(plan["label"]=="local.fish.companion.soak."+str(uuid.UUID(plan["uuid"])),"验收任务标签不符")
    if opt.command=="_run":
        supervise(out,plan)
        return
    current=read(out/"progress.json")
    registered=subprocess.run(["/bin/launchctl","print",GUI+"/"+plan["label"]],stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL,timeout=5).returncode==0
    if opt.command=="stop" and not current.get("ended") and registered:
        (out/"STOP").touch(exist_ok=True)
    print(json.dumps(dict(**current,launchd_registered=registered,stop_requested=(out/"STOP").exists(),
                          directory=str(out),label=plan["label"],rehearsal=plan["rehearsal"]),ensure_ascii=False,indent=2))


if __name__=="__main__":
    main()
