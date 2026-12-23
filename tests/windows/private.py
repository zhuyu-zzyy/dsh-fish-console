"""Exercise the actual bundled application over its private parent channel. Synthetic input only."""
from pathlib import Path
import httpx
import json
import os
import queue
import re
import secrets
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time

app=Path(sys.executable).resolve().parents[2]
assert (app/'FishCompanion.exe').exists()
work=app.parent
os.environ['FISH_NODE']=str(app/'Runtime/Node/node.exe')
os.environ['PATH']=str(Path(os.environ['SystemRoot'])/'System32')
from app.stores.memory_codec import codec
from app.stores.windows_signals import WindowsSignals
from winapp.database import Cluster
from winapp.screen import Screen
from app.core import win_vault


def guards(folder):
    assert codec('recipient',password=secrets.token_urlsafe(24))
    print('PASS packaged Node memory backup codec')
    s=WindowsSignals()
    for state in ['unknown','locked','sleeping','invalid']:
        s.update(state)
        assert s.read(False,1)[0] in ('unknown','locked','sleeping')
    s.last=('awake',time.monotonic()-10)
    assert s.read(False,1)==('unknown','unknown')
    assert not Screen(True,None).status()['permitted']
    marker=folder/'roundtrip.dpapi'
    stamp=secrets.token_hex(24)
    win_vault.save(marker,{'value':stamp})
    assert stamp.encode() not in marker.read_bytes() and win_vault.load(marker)['value']==stamp
    print('PASS fail-closed presence, QA screen denied and user DPAPI')
    with socket.socket() as blocked:
        blocked.bind(('127.0.0.1',0))
        blocked.listen()
        original=__import__('winapp.database',fromlist=['free_port'])
        choose=original.free_port
        first=[blocked.getsockname()[1]]
        original.free_port=lambda:first.pop() if first else choose()
        try:
            cluster=Cluster(folder/'db',app/'Runtime/PostgreSQL/bin')
            with cluster.running():
                assert cluster.port!=blocked.getsockname()[1]
                try:
                    with Cluster(cluster.base,cluster.bin).running():raise AssertionError('duplicate ownership')
                except OSError:pass
                backup=cluster.backup()
                with backup.open('ab') as f:f.write(b'invalid')
                try:cluster.restore(backup)
                except ValueError:pass
                else:raise AssertionError('must reject damaged dump')
        finally:original.free_port=choose
    print('PASS occupied port retry, exclusive lease, damaged dump refused')


def check(folder):
    env={k:v for k,v in os.environ.items() if k.upper() in {'WINDIR','SYSTEMROOT','PATH','SYSTEMDRIVE',
        'FISH_NODE','PATHEXT','PROCESSOR_ARCHITECTURE','USERNAME','USERDOMAIN','COMSPEC','PROGRAMFILES','PROGRAMDATA'}}
    env.update(LOCALAPPDATA=str(folder),TEMP=str(folder),TMP=str(folder),APPDATA=str(folder),USERPROFILE=str(folder),
               QQ_APP_ID='12345678',QQ_APP_SECRET='synthetic',LLM_API_KEY='synthetic',FISH_DATABASE_URL='invalid')
    child=sp.Popen([sys.executable,'-IB','-X','utf8','-m','winapp.service'],env=env,cwd=app/'Core/backend',
                   stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.PIPE,creationflags=sp.CREATE_NO_WINDOW)
    events=queue.Queue()
    def read():
        for line in child.stdout:events.put(json.loads(line))
        events.put({'op':'eof'})
    threading.Thread(target=read,daemon=True).start()
    def send(op,**extra):
        child.stdin.write((json.dumps(dict(op=op,**extra))+'\n').encode())
        child.stdin.flush()
    def wait(op,kind=None):
        until=time.monotonic()+80
        while time.monotonic()<until:
            data=events.get(timeout=max(1,until-time.monotonic()))
            if data['op'] in ('eof','failure'):raise AssertionError('unexpected '+data['op'])
            if data['op']==op and (not kind or data['data']['kind']==kind):return data
        raise TimeoutError(op)
    try:
        send('start',mode='QA')
        ready=wait('ready')
        assert ready['local'] and ready['show']
        url='http://127.0.0.1:'+str(ready['port'])
        native={'X-Fish-Native':ready['native']}
        with httpx.Client(base_url=url,trust_env=False,timeout=12) as c:
            assert c.get('/health').status_code==403
            assert c.get('/_app/pulse').status_code==403
            assert c.get('/_app/pulse',headers=native|{'Origin':url}).status_code==403
            assert c.get('/_app/pulse',headers=native|{'Host':'invalid'}).status_code==403
            state=c.get('/_app/pulse',headers=native).raise_for_status().json()
            assert state['muted'] and '不连接' in state['qq_state']
            assert c.get('/v1/desktop/state').status_code==403
            print('PASS isolated QA local mode, no native or device access from browser')
            send('device',id='pet',data={'kind':'ready'})
            bind=wait('event','bind')
            assert bind['id']=='pet' and bind['data']['localOnly']
            send('device',id='pet',data={'kind':'pause'})
            time.sleep(.5)
            assert not c.get('/_app/pulse',headers=native).json()['visible']
            send('device',id='pet',data={'kind':'resume'})
            wait('event','bind')
            print('PASS authenticated local pet, pause and reconnect')
            page=c.get('/_app/open',headers=native).raise_for_status()
            ticket=re.search(r"ticket:'([^']+)'",page.text)[1]
            assert c.get('/v1/mac/state').status_code in (401,403)
            c.headers.update({'Origin':url,'X-Fish-Browser':secrets.token_hex(32)})
            login=lambda:c.post('/v1/browser/session',json={'ticket':ticket})
            assert login().status_code==204 and login().status_code==401
            state=c.get('/v1/mac/state').raise_for_status().json()
            assert state['qa'] and not state['qq_enabled'] and not state['model_available']
            assert c.get('/v1/mac/state',headers={'X-Fish-Browser':secrets.token_hex(32)}).status_code in (401,403)
            for config in ({'qq_enabled':True},{'kimi_key':'synthetic'},{'database_mode':'existing'}):
                assert c.post('/v1/mac/config',json=config).status_code==422
            print('PASS one-use ticket, scoped management, QQ and external database refused')
            resp=c.post('/v1/mac/config',json={'kimi_url':'https://example.invalid/v1'})
            assert resp.raise_for_status().json()['pending_restart']
            wait('reload')
            assert child.wait(60)==0
            print('PASS local configuration reload without stdin shutdown deadlock')
    finally:
        if child.poll() is None:
            try:send('quit')
            except OSError:pass
            child.wait(75)
        for line in child.stderr:
            if re.fullmatch(rb'ERR [A-Za-z0-9_.: -]{1,250}',line.strip()):print(line.decode().strip())
        assert not (folder/'FishCompanion/Windows-QA/Database/cluster/postmaster.pid').exists()

if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='QA Private ',dir=work) as path:
        guards(Path(path))
        check(Path(path))

