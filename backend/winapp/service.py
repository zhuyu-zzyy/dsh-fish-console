"""Windows private child. All control takes place over inherited anonymous pipes."""
import asyncio
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sys
import threading
import traceback

import httpx
import uvicorn
from starlette.requests import Request
from starlette.responses import JSONResponse

from app.bootstrap import create_app
from app.core.config import ROOT, Settings
from app.core.version import release_version
from app.stores.companion_presence import signals
from macapp.preferences import Preferences, Invalid, NoModel, ObservedKimi, bound_vault
from macapp.service import attach, same
from .device import Device
from .database import Cluster
from app.core import win_vault as vault
from .screen import Screen


output_lock=threading.Lock()


def emit(op,**data):
    with output_lock:
        print(json.dumps(dict(op=op,**data)),flush=True)


def diagnostic(exc):
    frames=traceback.extract_tb(exc.__traceback__)[-5:]
    print('ERR',type(exc).__name__,' '.join(f'{Path(f.filename).name}:{f.lineno}' for f in frames),
          file=sys.stderr,flush=True)


class Profile:
    def __init__(self,mode):
        if mode not in {'QA','Dev','RC1'}:raise ValueError('unknown profile')
        self.root=Path(os.environ['LOCALAPPDATA'])/'FishCompanion'/('Windows-'+mode)
        if self.root.resolve()!=self.root or self.root.is_symlink():raise ValueError('invalid profile')
        self.root.mkdir(parents=True,exist_ok=True)
        self.options_file=self.root/'preferences.dpapi'
        self.credentials=self.root/'credentials.dpapi'
        self.qa=mode=='QA'
        self.mode=mode
        self.version=release_version()+'-win.rc1'
        self.login=False

    def options(self):
        opts=vault.load(self.options_file) if self.options_file.exists() else {}
        return opts|dict(database_mode='managed',qq_enabled=False)


class WindowsPreferences(Preferences):
    def port(self):
        return self.p.port

    def flags(self):
        return dict(login=self.p.login)

    def state(self,*args):
        return super().state(*args)|dict(platform='windows',qq_enabled=False,
            qq_state='候选版不连接正式 QQ', db_port=self.p.database.port,
            db_name=self.p.database.owner['db'],database_mode='managed')

    def _configure(self,body,owners):
        if body.get('qq_enabled'):
            raise Invalid('Windows 候选版禁止接入正式 QQ。请保留原设备。')
        if any(k.startswith('db_') for k in body) or body.get('database_mode','managed')!='managed':
            raise Invalid('本版本仅使用独立内置 PostgreSQL。')
        return super()._configure(body,owners)

    def write_options(self,config):
        vault.save(self.p.options_file,config)

    def _save_vault(self,raw):
        vault.save(self.p.credentials,raw)

    def _apply(self):
        self.revoked.set()


def boundary(app,port,native,cookie):
    host=f'127.0.0.1:{port}'

    async def gated(scope,receive,send):
        if scope['type']=='lifespan':return await app(scope,receive,send)
        if scope['type']!='http':return await send({'type':'websocket.close','code':1008})
        req=Request(scope)
        path=scope['path']
        h=req.headers
        ok=(req.client and req.client.host=='127.0.0.1' and h.getlist('host')==[host] and
            h.get('origin') in {None,'http://'+host} and h.get('sec-fetch-site') in {None,'none','same-origin'}
            and len(h.getlist('origin'))<=1 and not any(k.startswith(('x-forwarded-','forwarded')) for k in h))
        if path.startswith('/_app/'):
            ok=ok and 'origin' not in h and same(h.get('x-fish-native',''),native)
        elif path.startswith(('/v1/desktop/','/v1/preview-desktop/')):
            # Both independently authenticated by desktop_routes. No browser origin accepted.
            ok=ok and 'origin' not in h and 'sec-fetch-site' not in h and 'authorization' in h
        else:
            ok=(ok and (path.startswith(('/mac','/v1/','/assets/')) or path=='/health') and
                same(req.cookies.get('fish_mac_app',''),cookie) and
                not (path.startswith('/v1/settings/dsh') and req.method!='GET'))
        if not ok:return await JSONResponse({'detail':'仅限当前应用访问'},status_code=403)(scope,receive,send)
        return await app(scope,receive,send)
    return gated


async def serve(profile,pg,commands):
    raw=vault.load(profile.credentials) if profile.credentials.exists() and not profile.qa else {}
    cfg=profile.options()
    key=bound_vault(cfg,raw).get('kimi_key','')
    base=cfg.get('kimi_url',Settings.base_url)
    revoked=threading.Event()
    gateway=ObservedKimi(base,key,revoked) if key else NoModel()
    token=lambda:secrets.token_urlsafe(48)
    params=dict(vault=raw,revoked=revoked,native=token(),gateway=gateway)
    settings=Settings(pg.url,token(),token(),key,base_url=base,settings_token=token(),
        pet_directory=profile.root/'desktop',dsh_directory=profile.root/'unavailable')
    assert not settings.qq_app_id and not settings.qq_app_secret
    listener=socket.socket()
    listener.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
    listener.bind(('127.0.0.1',0))
    listener.listen()
    profile.port=listener.getsockname()[1]
    url=f'http://127.0.0.1:{profile.port}'
    devices={}
    def factory(path):
        instance=Device(path,url,not key,emit)
        devices[instance.id]=instance
        return instance

    screen=Screen(profile.qa,emit)
    app=create_app(settings,model=gateway,start_worker=bool(key),local_maintenance=True,
                   window_factory=factory,screen=screen)
    app.state.emotion_environment='development'
    gated=attach(app,settings,profile,params,None,preferences=WindowsPreferences,boundary=boundary)
    server=uvicorn.Server(uvicorn.Config(gated,proxy_headers=False,server_header=False,access_log=False,
        log_level='critical',timeout_graceful_shutdown=4,loop='asyncio',ws='none'))
    service=asyncio.create_task(server.serve(sockets=[listener]))
    queue=asyncio.Queue()
    loop=asyncio.get_running_loop()
    def reader():
        try:
            while line:=commands.readline(6*1024*1024):
                data=json.loads(line)
                if data.get('op')=='capture':
                    screen.accept(data)
                    continue
                loop.call_soon_threadsafe(queue.put_nowait,data)
                if data.get('op') in {'quit','restart','restore'}:return
        except (ValueError,OSError,RuntimeError):pass
        if not loop.is_closed():loop.call_soon_threadsafe(queue.put_nowait,dict(op='quit'))
    threading.Thread(target=reader,daemon=True,name='windows-parent').start()
    restore=None
    async with httpx.AsyncClient(base_url=url,trust_env=False,headers={'X-Fish-Native':params['native']}) as native:
        try:
            while not server.started:
                if service.done():raise RuntimeError('lifespan')
                await asyncio.sleep(.05)
            pulse=await native.get('/_app/pulse')
            pulse.raise_for_status()
            emit('ready',port=profile.port,native=params['native'],local=not key,show=pulse.json()['auto_open'])
            while not service.done() and not revoked.is_set():
                try:cmd=await asyncio.wait_for(queue.get(),.35)
                except asyncio.TimeoutError:continue
                try:
                    op=cmd['op']
                    if op=='quit':break
                    if op=='restart':revoked.set();break
                    if op=='signal':
                        profile.login=bool(cmd.get('login'))
                        signals().update(cmd['state'])
                    if op=='device':await devices[cmd['id']].incoming(cmd['data'])
                    if op in {'mute','dnd'}:
                        response=await native.post('/_app/change/'+op)
                        response.raise_for_status()
                    if op=='backup':
                        await asyncio.to_thread(pg.backup)
                        emit('backup')
                    if op=='restore':
                        if not re.fullmatch(r'backup-\d{8}-\d{6}-[a-f0-9]{6}\.dump',cmd['name']):
                            raise ValueError('invalid backup')
                        restore=pg.base/cmd['name']
                        revoked.set()
                except Exception as exc:
                    diagnostic(exc)
                    emit('failure')
        finally:
            for device in devices.values():await device.shutdown()
            server.should_exit=True
            await service
            listener.close()
    if restore:
        try:pg.restore(restore)
        except Exception as exc:diagnostic(exc);emit('failure')
    if revoked.is_set():emit('reload')


def main():
    # A preferences change can shut down the loop while the host still holds
    # its end open. Never leave a daemon holding the interpreter's stdin lock.
    commands=os.fdopen(os.dup(sys.stdin.fileno()),'rb')
    request=json.loads(commands.readline(512))
    if request.get('op')!='start':raise ValueError('missing parent')
    profile=Profile(request['mode'])
    profile.database=Cluster(profile.root/'Database',ROOT.parent.parent/'Runtime/PostgreSQL/bin')
    with profile.database.running() as pg:
        asyncio.run(serve(profile,pg,commands))


if __name__=='__main__':
    try:main()
    except Exception as exc:
        diagnostic(exc)
        sys.exit(1)

