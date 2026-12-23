"""A single owner, private loopback PostgreSQL, no service installation."""
from contextlib import contextmanager
import hashlib
import hmac
import json
import msvcrt
import os
from pathlib import Path
import secrets
import socket
import subprocess as sp
import tempfile
import time

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, text
import psycopg
from app.core.config import ROOT
from app.core.version import SCHEMA_REVISION
from app.core import win_vault as vault


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


class Cluster:
    def __init__(self, base, binaries):
        self.base = Path(base).absolute()
        self.bin = Path(binaries).resolve()
        self.data = self.base / 'cluster'
        self.marker = self.base / 'owner.dpapi'
        self.pid = None

    def tool(self, tool, *args, password=False):
        env = {k:v for k,v in os.environ.items() if not k.upper().startswith(('PG','FISH_', 'LLM_', 'QQ_'))}
        env.update(LC_ALL='C', PGCLIENTENCODING='UTF8')
        if password:
            env.update(PGPASSWORD=self.owner['password'], PGUSER=self.owner['user'],
                       PGHOST='127.0.0.1', PGPORT=str(self.port), PGCONNECT_TIMEOUT='4')
        rc = sp.run([self.bin / (tool+'.exe'), *args], cwd=self.base, env=env, stdin=sp.DEVNULL,
                    stdout=sp.DEVNULL, stderr=sp.DEVNULL, timeout=120, creationflags=sp.CREATE_NO_WINDOW)
        if rc.returncode:
            raise RuntimeError(f'{tool} failed ({rc.returncode})')

    def check(self):
        for p in (self.base,self.data,self.marker):
            if p.exists() and (p.is_symlink() or getattr(p,'is_junction',lambda:False)() or p.resolve()!=p):
                raise ValueError('数据库目录不能重定向')
        if not self.marker.exists():
            if self.data.exists():
                raise ValueError('拒绝使用来源不明的数据库')
            vault.save(self.marker,dict(path=str(self.base),user='fish_'+secrets.token_hex(6),
                       password=secrets.token_urlsafe(36),db='fish_windows',tag=secrets.token_hex(16)))
        self.owner = vault.load(self.marker)
        if self.owner['path'] != str(self.base):
            raise ValueError('数据库归属不匹配')
        if not self.data.exists():
            if self.owner.get('initialized'):
                raise ValueError('数据目录缺失，已停止以保护原有数据')
            with tempfile.NamedTemporaryFile(dir=self.base,delete=False) as pw:
                pw.write((self.owner['password']+'\n').encode())
            try:
                # initdb injects the ANSI Windows share path in its bootstrap SQL.
                # Keep the maintenance templates byte-transparent. All app DBs use UTF8.
                self.tool('initdb','-D','cluster','-E','SQL_ASCII','--locale=C','-U',self.owner['user'],
                          '--auth=scram-sha-256','--pwfile='+Path(pw.name).name)
            finally:
                Path(pw.name).unlink(missing_ok=True)
            (self.data/'fish.owner').write_text(self.owner['tag'],encoding='ascii')
        if (self.data/'fish.owner').read_text(encoding='ascii')!=self.owner['tag'] or (
                self.data/'PG_VERSION').read_text().strip()!='17':
            raise ValueError('数据库版本或标识不符')

    def start(self):
        self.check()
        for attempt in range(3):
            self.port = free_port()
            try:
                self.tool('pg_ctl','-D','cluster','-l','server.log','-w','-t','25','-o',
                          f'-h 127.0.0.1 -p {self.port} -c log_min_error_statement=panic -c log_statement=none -c log_parameter_max_length_on_error=0','start')
                break
            except RuntimeError:
                if attempt==2 or (self.data/'postmaster.pid').exists(): raise
        self.pid = self.identity()
        if not self.pid: raise RuntimeError('数据库进程校验失败')
        o = self.owner
        self.dsn = f"postgresql://{o['user']}:{o['password']}@127.0.0.1:{self.port}/"
        with psycopg.connect(self.dsn+'postgres',autocommit=True,connect_timeout=4) as conn:
            if not conn.execute("select 1 from pg_database where datname=%s",(o['db'],)).fetchone():
                if o.get('initialized'): raise ValueError('原数据库缺失')
                conn.execute("CREATE DATABASE fish_windows TEMPLATE template0 ENCODING 'UTF8'")
        self.url = self.dsn.replace('postgresql:', 'postgresql+psycopg:')+o['db']
        self.migrate()
        if not o.get('initialized'):
            o['initialized']=True
            vault.save(self.marker,o)

    def identity(self):
        info=(self.data/'postmaster.pid').read_bytes().splitlines()
        if len(info)>=4 and int(info[3])==self.port:
            return info[0],info[2]

    def stop(self):
        if self.pid and (self.data/'postmaster.pid').exists() and self.pid==self.identity():
            self.tool('pg_ctl','-D','cluster','-w','-t','90','-m','fast','stop')
        self.pid=None

    def migrate(self):
        cfg=Config(str(ROOT/'alembic.ini'))
        cfg.set_main_option('script_location',str(ROOT/'migrations').replace('%','%%'))
        scripts=ScriptDirectory.from_config(cfg)
        if scripts.get_current_head()!=SCHEMA_REVISION: raise RuntimeError('迁移头不匹配')
        engine=create_engine(self.url,hide_parameters=True)
        try:
            with engine.begin() as conn:
                version=conn.scalar(text("select to_regclass('public.alembic_version')"))
                if version:
                    current=conn.scalar(text('select version_num from alembic_version'))
                    if current==SCHEMA_REVISION:return
                    if current not in {r.revision for r in scripts.walk_revisions()}:raise ValueError('未知版本')
                    self.backup()
                elif self.owner.get('initialized') or conn.scalar(text(
                        "select count(*) from pg_tables where schemaname='public'")):
                    raise ValueError('禁止初始化未识别的数据库')
                cfg.attributes['connection']=conn
                command.upgrade(cfg,'head')
                if not version:
                    # The shared migration predates local chat and leaves the empty
                    # home room disabled. Only seed newly created Windows profiles.
                    conn.exec_driver_sql("UPDATE fish_workspaces SET enabled=true WHERE id='home'")
                    conn.exec_driver_sql("""UPDATE fish_desktop_preferences SET options=options::jsonb ||
                        '{"auto_open":true,"scale":50,"scene":"main","voice":false}'::jsonb""")
        finally:engine.dispose()

    def backup(self):
        name='backup-'+time.strftime('%Y%m%d-%H%M%S')+'-'+secrets.token_hex(3)+'.dump'
        self.tool('pg_dump','-Fc','-f',name,self.owner['db'],password=True)
        path=self.base/name
        vault.save(path.with_suffix('.proof'),dict(tag=self.owner['tag'],sha=hashlib.sha256(path.read_bytes()).hexdigest()))
        return path

    def restore(self,path):
        # Called only with the service stopped. Keep the prior DB for rollback.
        path=Path(path).resolve()
        if path.parent!=self.base or path.suffix!='.dump':raise ValueError('仅允许恢复本档案的备份')
        proof=vault.load(path.with_suffix('.proof'))
        if proof!=dict(tag=self.owner['tag'],sha=hashlib.sha256(path.read_bytes()).hexdigest()):
            raise ValueError('备份验证失败')
        self.backup()
        name='restored_'+secrets.token_hex(8)
        self.tool('createdb','-T','template0','-E','UTF8',name,password=True)
        self.tool('pg_restore','-1','--no-owner','-d',name,path.name,password=True)
        self.url=self.dsn.replace('postgresql:', 'postgresql+psycopg:')+name
        self.migrate()
        self.owner['db']=name
        vault.save(self.marker,self.owner)

    @contextmanager
    def running(self):
        self.base.mkdir(parents=True,exist_ok=True)
        with (self.base/'lease').open('a+b') as handle:
            handle.seek(0)
            msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
            try:
                self.start()
                yield self
            finally:self.stop()

