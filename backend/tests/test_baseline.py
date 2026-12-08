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


def test_unrelated_listener_cannot_be_reused():
    with httpx.Client(base_url="http://monitor.test", transport=httpx.MockTransport(
            lambda _: httpx.Response(200, json={"status": "ok", "build": build_id()}))) as client:
        with pytest.raises(RuntimeError, match="端口"):
            monitor_running(client)
