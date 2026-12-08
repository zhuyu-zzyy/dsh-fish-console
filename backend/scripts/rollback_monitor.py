"""Serve the phase 0 monitor on the retained database while all external workers are stopped."""
from dataclasses import replace

from starlette.responses import JSONResponse

from app.bootstrap import create_app
from app.core.config import Settings


def readonly_app():
    settings = replace(Settings.load(), qq_app_id="", qq_app_secret="", api_key="")
    app = create_app(settings, start_worker=False)

    @app.middleware("http")
    async def monitor_only(request, next_handler):
        if request.method not in {"GET", "HEAD"} and request.url.path != "/v1/admin/session":
            return JSONResponse({"detail": "rollback_monitor_only"}, status_code=503)
        return await next_handler(request)
    return app
