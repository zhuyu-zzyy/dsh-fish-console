"""Exercise the previous native test suite on disposable PostgreSQL only."""
import asyncio
import json
import os
from pathlib import Path
import socket
import sys


def restrict_ip(event, args):
    if event != "socket.connect":
        return
    sock, address = args
    if sock.family == socket.AF_UNIX:
        return
    if sock.family == socket.AF_INET and address[0] == "127.0.0.1" and address[1] >= 49152:
        return
    raise PermissionError("Only the high ephemeral port of the local fixture is permitted")


def run_case(case, output):
    out = output.resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=True)
    sys.addaudithook(restrict_ip)
    from smoke_agent import empty_cluster
    if case == "chat":
        import check_desktop_chat_native as check
        with empty_cluster() as work:
            asyncio.run(check.exercise(work, out, None))
    elif case in ("qq", "pet"):
        import check_companion_topics_native as check
        with empty_cluster() as work:
            outcome = asyncio.run(check.exercise(work,out,case,None))
        (out/(case+"-handoff.json")).write_text(json.dumps(outcome,ensure_ascii=False,indent=2))
    elif case == "routing":
        import check_companion_routing_native as check
        with empty_cluster() as work:
            outcome = asyncio.run(check.exercise(work,None))
        (out/"native-routing.json").write_text(json.dumps(outcome,ensure_ascii=False,indent=2))
    elif case == "geometry":
        import check_screen_geometry
        check_screen_geometry.main()
    else:
        raise ValueError("unknown case")
    print(case, "passed")


if __name__ == "__main__":
    os.umask(0o077)
    run_case(sys.argv[1], Path(sys.argv[2]))
