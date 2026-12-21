"""A child owns the postmaster handle. EOF follows manager death even on SIGKILL."""
import os
import select
import signal
import subprocess
import sys


def main():
    stop = False

    def request(*_):
        nonlocal stop
        stop = True
    signal.signal(signal.SIGINT, request)
    signal.signal(signal.SIGTERM, request)
    service = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=sys.stderr,
                               stderr=sys.stderr, start_new_session=True)
    try:
        print(service.pid, flush=True)
        while not stop and service.poll() is None:
            if select.select([0], [], [], .5)[0] and not os.read(0, 1):
                break
    finally:
        if service.poll() is None:
            service.send_signal(signal.SIGINT)
        returncode = service.wait()
    return returncode


if __name__ == "__main__":
    sys.exit(main())
