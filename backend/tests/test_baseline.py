from pathlib import Path
from runpy import run_path

import httpx
import pytest

from app.core.version import build_id


monitor_running = run_path(str(Path(__file__).resolve().parents[1] / "scripts/start_monitor.py"))["monitor_running"]


@pytest.mark.parametrize("build", [None, "old-build", build_id()])
def test_launcher_recognizes_running_builds(build):
    def respond(request):
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ok", **({"build": build} if build else {})})
        return httpx.Response(200, json={"info": {"title": "小肥鱼陪伴服务"}, "paths": {"/v1/admin/channels/qq": {}}})

    with httpx.Client(base_url="http://monitor.test", transport=httpx.MockTransport(respond)) as client:
        assert monitor_running(client) == (build or "legacy")


def test_login_across_builds_requires_the_same_local_checkout_and_protocol(monkeypatch):
    launcher = run_path(str(Path(__file__).resolve().parents[1] / "scripts/start_monitor.py"))
    if not hasattr(launcher["os"], "getuid"):
        monkeypatch.setattr(launcher["os"], "getuid", lambda: 501, raising=False)
    cwd = Path(__file__).resolve().parents[1]
    entry = "python -m uvicorn app.bootstrap:create_app --factory --host 127.0.0.1 --port 18764"
    evidence = ["42", "n" + str(cwd), entry]
    def inspect(args, **kwargs):
        return evidence[2] if args[0].endswith("/ps") else evidence[1] if "-Fn" in args else evidence[0]
    monkeypatch.setattr(launcher["subprocess"], "check_output", inspect)
    paths = {"/v1/browser/session":{"post":{}}}
    def respond(request):
        return httpx.Response(200, json={"schema_revision":"0009_companion_perception", "paths":paths})
    with httpx.Client(base_url="http://monitor.test", transport=httpx.MockTransport(respond)) as client:
        compatible = launcher["compatible_local_login"]
        assert compatible(client)
        evidence[1] = "n/another/checkout"
        assert not compatible(client)
        evidence[1], evidence[2] = "n" + str(cwd), "other program"
        assert not compatible(client)
        evidence[2] = entry
        paths.clear()
        assert not compatible(client)


def test_unrelated_listener_cannot_be_reused():
    with httpx.Client(base_url="http://monitor.test", transport=httpx.MockTransport(
            lambda _: httpx.Response(200, json={"status": "ok", "build": build_id()}))) as client:
        with pytest.raises(RuntimeError, match="端口"):
            monitor_running(client)
