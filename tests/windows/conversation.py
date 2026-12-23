"""A real Agent run with the Windows device adapter and a loopback-only fake K3 endpoint."""
import json
import os
from pathlib import Path
import queue
import secrets
import subprocess as sp
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer

if __name__=='__main__' and '--fixture' in sys.argv:
    from winapp import service
    from app.stores.kimi import Kimi
    class Loopback(Kimi):
        status,last='模拟','未调用'
        def __init__(self,base,key,revoked):
            super().__init__('http://127.0.0.1:%d/v1'%int(sys.argv[-1]),'', 'kimi-k3')
            self.options['trust_env']=False
    service.ObservedKimi=Loopback
    service.bound_vault=lambda *_:{'kimi_key':'local-fixture'}
    service.main()
    sys.exit()

prompt='测试输入'+secrets.token_hex(8)
answer='本地测试回复'+secrets.token_hex(8)
calls=[]
class Fake(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_POST(self):
        data=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path!='/v1/chat/completions':
            self.send_error(404)
            return
        calls.append(data)
        stream=data.get('stream',False)
        field='delta' if stream else 'message'
        chunk=json.dumps(dict(id='synthetic',model='kimi-k3',choices=[{
            'index':0,field:dict(role='assistant',content=answer),'finish_reason':'stop'}]))
        if stream:chunk='data: '+chunk+'\n\ndata: [DONE]\n\n'
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream' if stream else 'application/json')
        self.end_headers()
        self.wfile.write(chunk.encode())

def drill(app,folder,initialize):
    from sqlalchemy import create_engine,text
    from alembic import command
    from alembic.config import Config
    from winapp.database import Cluster
    from app.core.config import ROOT
    temp=folder.resolve()
    assert temp.parent==app.parent and temp.name.startswith('QA Chat ')
    base=temp/'FishCompanion/Windows-QA/Database'
    cluster=Cluster(base,app/'Runtime/PostgreSQL/bin')
    with cluster.running():
        cfg=Config(str(ROOT/'alembic.ini'))
        cfg.set_main_option('script_location',str(ROOT/'migrations').replace('%','%%'))
        engine=create_engine(cluster.url,hide_parameters=True)
        try:
            with engine.begin() as conn:
                cfg.attributes['connection']=conn
                def check_rows():
                    rows=conn.execute(text("""select r.id,r.status,o.delivered_message_id,m.text
                        from reply_runs r join outbox o on o.run_id=r.id join messages m on m.id=o.delivered_message_id
                        where r.reason='desktop_chat'""")).all()
                    assert len(rows)==1 and rows[0][3]==answer
                    assert conn.scalar(text('select count(*) from messages where text=:q'),{'q':prompt})==1
                    return rows
                if not initialize:
                    assert any(base.glob('backup-*.proof'))
                    before=check_rows()
                command.downgrade(cfg,'0014_companion_routing')
                assert conn.scalar(text('select version_num from alembic_version'))=='0014_companion_routing'
                if not initialize:
                    assert check_rows()==before
                    command.upgrade(cfg,'head')
                    assert check_rows()==before
                    print('PASS 0014 to head, new chat and receipt, downgrade to 0014 and upgrade retain IDs and text')
        finally:engine.dispose()

def check(app,folder,port):
    env={k:v for k,v in os.environ.items() if k.upper() in {'WINDIR','SYSTEMROOT','SYSTEMDRIVE',
        'PATHEXT','PROCESSOR_ARCHITECTURE','USERNAME','USERDOMAIN','COMSPEC','PROGRAMFILES','PROGRAMDATA'}}
    env.update(LOCALAPPDATA=str(folder),TEMP=str(folder),TMP=str(folder),APPDATA=str(folder),USERPROFILE=str(folder),
               PATH=str(Path(os.environ['SystemRoot'])/'System32'),FISH_NODE=str(app/'Runtime/Node/node.exe'))
    p=sp.Popen([sys.executable,'-IB','-X','utf8',__file__,'--fixture',str(port)],cwd=app/'Core/backend',
               env=env,stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL,creationflags=sp.CREATE_NO_WINDOW)
    events=queue.Queue()
    def read():
        for line in p.stdout:events.put(json.loads(line))
        events.put({'op':'eof'})
    threading.Thread(target=read,daemon=True).start()
    def send(op,**extra):
        p.stdin.write((json.dumps(dict(op=op,**extra))+'\n').encode())
        p.stdin.flush()
    def device(id,**data):send('device',id=id,data=data)
    def until(filter_,timeout=45):
        limit=time.monotonic()+timeout
        while time.monotonic()<limit:
            m=events.get(timeout=max(1,limit-time.monotonic()))
            if m['op'] in ('eof','failure'):raise AssertionError(m['op'])
            if filter_(m):return m
        raise TimeoutError()
    def event(id,kind):
        return until(lambda m:m.get('id')==id and m.get('data',{}).get('kind')==kind and not m['data'].get('offline'))['data']
    try:
        send('start',mode='QA')
        assert not until(lambda m:m['op']=='ready',90)['local']
        device('pet',kind='ready')
        b=event('pet','bind')
        assert b['chatEnabled'] and not b['localOnly']
        device('preview',kind='ready')
        preview=event('preview','bind')
        assert preview['localOnly'] and not preview['chatEnabled']
        req=dict(kind='desktopMessage',text=prompt,request_id=secrets.token_hex(16))
        device('preview',generation=preview['generation'],**req)
        device('pet',generation=b['generation']-1,**req)
        time.sleep(1)
        assert not calls
        print('PASS preview and stale pet cannot submit',flush=True)
        for _ in range(2):
            device('pet',generation=b['generation'],**req)
            assert not event('pet','desktopSent').get('error')
        for _ in range(12):
            item=event('pet','activity')
            print('QA state',item['state'],flush=True)
            assert item['state'] not in ('failed','timed_out','cancelled')
            if item['state']=='completed':
                assert item.get('text')==answer and item['selected']
                break
        else:raise AssertionError('missing final delivery')
        messages=calls[0]['messages']
        assert any(prompt in str(m) for m in messages) and any(m['role']=='system' for m in messages)
        assert len([c for c in calls if prompt in str(c['messages']) and not c.get('response_format')])==1
        print('PASS desktop intent, real Agent context, duplicate request and local caption')
    finally:
        if p.poll() is None:send('quit')
        assert p.wait(85)==0
        assert not (folder/'FishCompanion/Windows-QA/Database/cluster/postmaster.pid').exists()

if __name__=='__main__':
    app=Path(sys.executable).resolve().parents[2]
    assert (app/'FishCompanion.exe').exists()
    with tempfile.TemporaryDirectory(prefix='QA Chat ',dir=app.parent) as tmp, ThreadingHTTPServer(('127.0.0.1',0),Fake) as srv:
        threading.Thread(target=srv.serve_forever,daemon=True).start()
        try:
            drill(app,Path(tmp),True)
            check(app,Path(tmp),srv.server_port)
            drill(app,Path(tmp),False)
        finally:srv.shutdown()

