"""DPAPI CurrentUser storage. Refuse unavailable profiles, never write plaintext."""
import ctypes as c
import json
import os
from pathlib import Path
import tempfile


class Blob(c.Structure):
    _fields_ = [('size', c.c_uint32), ('data', c.c_void_p)]


def protect(raw, decrypt=False):
    data = c.create_string_buffer(raw)
    source, result = Blob(len(raw), c.addressof(data)), Blob()
    func = c.windll.crypt32.CryptUnprotectData if decrypt else c.windll.crypt32.CryptProtectData
    if not func(c.byref(source), None, None, None, None, 1, c.byref(result)):
        raise c.WinError()
    try:
        return c.string_at(result.data, result.size)
    finally:
        c.windll.kernel32.LocalFree(c.c_void_p(result.data))


def save(path, value):
    data = protect(json.dumps(value).encode())
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)


def load(path):
    if path.is_symlink() or path.stat().st_size > 131072:
        raise ValueError('配置文件无效')
    return json.loads(protect(path.read_bytes(), True))

