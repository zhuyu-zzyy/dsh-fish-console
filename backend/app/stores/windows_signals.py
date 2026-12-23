"""No event content or application names are read. Allow only a fresh native heartbeat."""
import ctypes as c
from time import monotonic


class LastInput(c.Structure):
    _fields_ = [('size',c.c_uint32),('tick',c.c_uint32)]


class WindowsSignals:
    last = ('unknown', 0)

    def update(self,state):
        self.last = (state,monotonic())

    def read(self,collect_activity,minutes):
        state,stamp=self.last
        if not 0<=monotonic()-stamp<6:
            return 'unknown','unknown'
        if state!='awake':
            return (state if state in {'sleeping','locked'} else 'unknown'),'unknown'
        user=c.windll.user32
        user.OpenInputDesktop.restype=c.c_void_p
        desk=user.OpenInputDesktop(0,False,1)
        if not desk:return 'unknown','unknown'
        try:
            name=c.create_unicode_buffer(128)
            used=c.c_uint()
            if not user.GetUserObjectInformationW(c.c_void_p(desk),2,name,c.sizeof(name),c.byref(used)):
                return 'unknown','unknown'
            if name.value.lower()!='default':return 'locked','unknown'
        finally:user.CloseDesktop(c.c_void_p(desk))
        if not collect_activity:return 'awake','not_authorized'
        last=LastInput(c.sizeof(LastInput),0)
        if not user.GetLastInputInfo(c.byref(last)):return 'awake','unknown'
        age=(c.windll.kernel32.GetTickCount()-last.tick)&0xffffffff
        return 'awake','recent' if age<minutes*60000 else 'idle'

