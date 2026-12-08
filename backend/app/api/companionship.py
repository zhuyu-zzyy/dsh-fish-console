from pathlib import Path
from typing import Literal
from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import FileResponse
from app.schemas.companionship import CompanionEdit, Trial, ScreenAction, ScreenAnalysis, ScreenEdit
from app.service.companion_scheduler import CompanionError
from app.service.perception import PerceptionError
from .routes import bearer


def companion_routes(scheduler, screen, authorize_settings, monitor_token, monitors):
    pages = APIRouter()

    def private(response: Response):
        response.headers["Cache-Control"] = "no-store"

    @pages.get("/assets/companion-settings.js", include_in_schema=False)
    def script():
        return FileResponse(
            Path(__file__).with_name("companion-settings.js"), media_type="text/javascript"
        )

    @pages.get(
        "/v1/admin/companion-status",
        dependencies=[Depends(bearer(monitor_token, monitors)), Depends(private)],
    )
    def monitor():
        return scheduler.monitor()

    api = APIRouter(prefix="/v1/settings", dependencies=[Depends(authorize_settings), Depends(private)])

    def call(fn, *args):
        try:
            return fn(*args)
        except (CompanionError, PerceptionError) as e:
            raise HTTPException(409, str(e)) from None

    @api.get("/companion")
    def state():
        return scheduler.state()

    @api.put("/companion")
    def save(edit: CompanionEdit):
        return call(scheduler.configure, edit)

    @api.post("/companion/trials")
    def trial(edit: Trial):
        return call(scheduler.trial, edit)

    @api.post("/companion/tasks/{id}/{operation}")
    def finish(id: str, operation: Literal["cancel", "end-wait"]):
        return call(scheduler.finish, id, operation)

    @api.get("/perception")
    def current():
        return screen.state()

    @api.put("/perception")
    def configure(edit: ScreenEdit):
        return call(screen.configure, edit)

    @api.post("/perception/preview")
    def capture(edit: ScreenAction):
        return call(screen.capture, edit)

    @api.post("/perception/probe")
    def probe():
        return call(screen.probe)

    @api.post("/perception/analyze")
    def analyze(edit: ScreenAnalysis):
        return call(screen.analyze, edit)

    pages.include_router(api)
    return pages
