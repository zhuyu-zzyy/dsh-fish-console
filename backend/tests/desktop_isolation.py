"""Select the existing host barrier or verify the release drill's stronger enclosing barrier."""
import errno
import json
import os
from pathlib import Path
import socket


def barrier(profile):
    protected = os.environ.get("FISH_QA_PROTECTED")
    if not protected:
        return ["/usr/bin/sandbox-exec", "-p", profile]
    for path in json.loads(protected):
        try:
            Path(path).stat()
        except PermissionError:
            continue
        raise RuntimeError("Desktop drill can access protected path: " + path)
    for target in (("127.0.0.1", 18764), ("192.0.2.1", 443)):
        with socket.socket() as check:
            if check.connect_ex(target) not in (errno.EPERM, errno.EACCES):
                raise RuntimeError("Missing desktop network barrier")
    return []
