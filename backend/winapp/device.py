"""Same device stream, chat intent and receipts as the standalone renderer."""
import asyncio
import json
import secrets
from time import monotonic
import httpx
from scripts.desktop_pet import DesktopHost


class Device(DesktopHost):
    def __init__(self, path, url, local, emit):
        path.mkdir(parents=True,exist_ok=True)
        super().__init__(path,url)
        self.id='preview' if path.name=='emotion-preview' else 'pet'
        self.local_only=local or self.id=='preview'
        self.visible=False
        self.emit=emit
        self.token=secrets.token_urlsafe(48)
        self.loop=asyncio.get_running_loop()
        self.queue=asyncio.Queue(maxsize=128)
        self.client=httpx.AsyncClient(base_url=url,headers={'Authorization':'Bearer '+self.token},
            timeout=httpx.Timeout(6,read=None),trust_env=False)
        self.task=self.loop.create_task(self.read_native())

    async def next_message(self):
        return await self.queue.get()

    async def send(self,kind,**payload):
        if self.visible:
            self.emit('event',id=self.id,data=dict(kind=kind,generation=self.generation,**payload))

    def authenticated(self,value):
        return secrets.compare_digest(value.encode(),self.token.encode())

    def confirms_input(self,digest):
        intent=self.input_intent
        ok=bool(self.id=='pet' and self.connected and self.visible and intent and
                monotonic()<intent[1] and secrets.compare_digest(intent[0],digest))
        if ok:self.input_intent=None
        return ok

    async def incoming(self,data):
        kind=data.get('kind')
        if kind in {'pause','close'}:
            await self.visibility(False)
            if kind=='close':self.ready.clear()
        elif kind=='resume':
            if self.ready.is_set():await self.visibility(True)
        elif kind=='ready':
            if not self.ready.is_set():
                self.visible=True
                await self.queue.put(b'{"kind":"ready"}')
        elif self.visible and data.get('generation')==self.generation and kind in {
                'setRotation','setDefault','appearanceChange','view','presenceSample','mouth','topicList',
                'captioned','playback','desktopMessage'}:
            if self.id=='preview' and kind in {'desktopMessage','captioned','topicList'}:return
            if len(json.dumps(data))<=32768 and not self.queue.full():
                self.queue.put_nowait(json.dumps(data).encode())

    def status(self):
        return dict(opened=self.ready.is_set(),ready=self.ready.is_set(),visible=self.visible,
            connected=self.connected,view=self.view,metrics=dict(self.metrics),muted=not self.options.voice,
            scale=self.options.scale,scene=self.options.scene,local_only=self.local_only)

    def action(self,action):
        if action not in {'open','recall','hide','close','stopSpeech'}:raise ValueError('不支持该操作')
        self.emit('window',id=self.id,action=action)
        return self.status()

    request=action

    async def probe(self):
        key=secrets.token_hex(8)
        f=self.presence_probes[key]=self.loop.create_future()
        generation=self.generation
        try:
            await self.send('presenceProbe',request=key)
            result=await asyncio.wait_for(f,.75)
            return result if self.connected and generation==self.generation and self.visible else 'unknown'
        finally:self.presence_probes.pop(key,None)

    def routing_presence(self):
        if not self.visible:return 'offline'
        if not self.connected or self.task.done():return 'unknown'
        try:return asyncio.run_coroutine_threadsafe(self.probe(),self.loop).result(1)
        except (RuntimeError,TimeoutError):return 'unknown'

    async def shutdown(self):
        await self.visibility(False)
        self.task.cancel()
        await asyncio.gather(self.task,return_exceptions=True)
        await self.client.aclose()

