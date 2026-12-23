"""Read only display/session booleans and, on grant, the age of the last HID event."""
import ctypes as C
from functools import lru_cache
import math
import sys
from time import monotonic, time


def function(lib, name, result, *arguments):
    fn = getattr(lib, name)
    fn.restype, fn.argtypes = result, arguments
    return fn


class MacSignals:
    def __init__(self):
        p, u = C.c_void_p, C.c_uint32
        root = "/System/Library/Frameworks/"
        cg = C.CDLL(root + "CoreGraphics.framework/CoreGraphics")
        cf = C.CDLL(root + "CoreFoundation.framework/CoreFoundation")
        self.session = function(cg, "CGSessionCopyCurrentDictionary", p)
        self.display = function(cg, "CGMainDisplayID", u)
        self.asleep = function(cg, "CGDisplayIsAsleep", u, u)
        self.idle = function(cg, "CGEventSourceSecondsSinceLastEventType", C.c_double, C.c_int32, u)
        create = function(cf, "CFStringCreateWithCString", p, p, C.c_char_p, u)
        self.get = function(cf, "CFDictionaryGetValue", p, p, p)
        self.type_id = function(cf, "CFGetTypeID", C.c_ulong, p)
        self.bool_type = function(cf, "CFBooleanGetTypeID", C.c_ulong)()
        self.boolean = function(cf, "CFBooleanGetValue", C.c_ubyte, p)
        self.release = function(cf, "CFRelease", None, p)
        self.keys = [create(None, key, 0x08000100) for key in
                     (b"CGSSessionScreenIsLocked", b"kCGSSessionOnConsoleKey", b"kCGSessionLoginDoneKey")]

    def read(self, collect_activity, minutes):
        display = self.display()
        session = self.session()
        if not session or not display:
            if session:
                self.release(session)
            return "unknown", "unknown"
        try:
            values = [self.get(session, key) for key in self.keys]
            flags = [bool(self.boolean(v)) if v and self.type_id(v) == self.bool_type else None for v in values]
            locked, console, logged_in = flags
            # The unlocked session normally omits the lock key; an unrecognised value is inconclusive.
            if self.asleep(display):
                return "sleeping", "unknown"
            if locked is True or console is False:
                return "locked", "unknown"
            if console is not True or logged_in is not True or (values[0] and locked is None):
                return "unknown", "unknown"
            if not collect_activity:
                return "awake", "not_authorized"
            elapsed = self.idle(1, 0xffffffff)
            if not math.isfinite(elapsed) or elapsed < 0:
                return "awake", "unknown"
            return "awake", "recent" if elapsed < minutes * 60 else "idle"
        finally:
            self.release(session)


@lru_cache(maxsize=1)
def signals():
    if sys.platform == "win32":
        from .windows_signals import WindowsSignals
        return WindowsSignals()
    return MacSignals()


def display_available():
    try:
        return sys.platform in {"darwin", "win32"} and signals().read(False, 1)[0] == "awake"
    except (AttributeError, OSError, ValueError):
        return False


def local_sample(window, options):
    started, wall = monotonic(), time()
    try:
        machine, activity = (signals().read(options.mac_activity, options.recent_minutes)
                             if sys.platform in {"darwin", "win32"} else ("unknown", "unknown"))
        desktop = window.routing_presence()
        if (desktop not in {"offline", "interactive", "chat_open", "unknown"}
                or not 0 <= monotonic() - started <= 2 or not 0 <= time() - wall <= 2):
            return "unknown", "unknown", "unknown"
        return machine, activity, desktop
    except (AttributeError, OSError, ValueError):
        return "unknown", "unknown", "unknown"

