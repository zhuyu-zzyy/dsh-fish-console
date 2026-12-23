"""A manual single-use native capture, after Perception has checked its purpose and grant."""
import ctypes as c
from threading import Event, Lock
import secrets
from app.stores.companion_presence import display_available


class Screen:
    def __init__(self,qa,emit):
        self.qa,self.emit=qa,emit
        self.guard=Lock()
        self.pending=None
        self.done=Event()

    def status(self):
        u=c.windll.user32
        return dict(supported=True,permitted=display_available() and not self.qa,
                    width=u.GetSystemMetrics(0),height=u.GetSystemMetrics(1))

    def accept(self,cmd):
        if self.pending and self.pending==cmd.get('id'):
            self.result=cmd.get('image')
            self.done.set()

    def capture(self,opts):
        view=self.status()
        if (not view['permitted'] or min(opts.x,opts.y)<0 or opts.x+opts.width>view['width']
                or opts.y+opts.height>view['height']):
            raise ValueError('桌面不可用或预览区域越界')
        with self.guard:
            self.done.clear()
            self.result=None
            self.pending=secrets.token_hex(16)
            try:
                self.emit('capture',id=self.pending,x=opts.x,y=opts.y,width=opts.width,height=opts.height)
                if self.done.wait(25) and self.result and display_available():
                    return dict(image=self.result,width=opts.width,height=opts.height)
                raise ValueError('已取消本次本机预览')
            finally:self.pending=self.result=None

