from types import SimpleNamespace
from tempfile import TemporaryDirectory
import pytest

from app.schemas.companionship import CompanionOptions
from app.stores import companion_presence as sensors
from app.stores.pet_window import PetWindow


@pytest.mark.parametrize("locked,console,login,screen_off,expected", [
    (None,True,True,False,"awake"), (True,True,True,False,"locked"),
    (None,False,True,False,"locked"), (None,True,True,True,"sleeping"),
    (None,None,True,False,"unknown"), (None,True,False,False,"unknown"),
])
def test_mac_session_fields_and_idle_opt_in(locked,console,login,screen_off,expected):
    values={name:flag for name,flag in zip((11,12,13),(locked,console,login)) if flag is not None}
    idle_calls=[]
    fake=SimpleNamespace(display=lambda:7,session=lambda:1,keys=(11,12,13),get=lambda s,key:key if key in values else None,
        type_id=lambda p:5,bool_type=5,boolean=lambda p:values[p],release=lambda _:None,asleep=lambda _:screen_off,
        idle=lambda source,kind:idle_calls.append((source,kind)) or 359)
    state,activity=sensors.MacSignals.read(fake,False,5)
    assert state==expected and not idle_calls and activity in {"unknown","not_authorized"}
    state,activity=sensors.MacSignals.read(fake,True,5)
    assert state==expected
    if state=="awake":
        assert activity=="idle" and idle_calls==[(1,0xffffffff)]
    else:assert not idle_calls


def test_known_disconnection_and_unresponsive_are_distinct(monkeypatch):
    # macOS AF_UNIX addresses are limited to 104 bytes, independent of filesystem limits.
    with TemporaryDirectory(dir="/private/tmp" if sensors.sys.platform == "darwin" else None,prefix="fish-pres-") as short_path:
        win=PetWindow(short_path)
        assert win.routing_presence()=="offline"
    def stalled(_):raise TimeoutError()
    monkeypatch.setattr(win,"request",stalled)
    assert win.routing_presence()=="unknown"
    monkeypatch.setattr(sensors,"signals",lambda:SimpleNamespace(read=lambda *args:("awake","recent")))
    monkeypatch.setattr(sensors.sys,"platform","darwin")
    times=iter((1,6))
    monkeypatch.setattr(sensors,"monotonic",lambda:next(times))
    assert sensors.local_sample(win,CompanionOptions())==("unknown","unknown","unknown")
    monkeypatch.setattr(win,"request",lambda _:{"desktop":"interactive"})
    monkeypatch.setattr(sensors,"monotonic",lambda:1)
    for end in (35,-35):
        clock=iter((0,end));monkeypatch.setattr(sensors,"time",lambda:next(clock))
        assert sensors.local_sample(win,CompanionOptions(mac_activity=True))==("unknown","unknown","unknown")

