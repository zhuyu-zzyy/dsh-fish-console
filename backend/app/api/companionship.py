from pathlib import Path
from typing import Literal
from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import FileResponse
from app.domain.companion_routing import Simulation
from app.schemas.companionship import CompanionEdit, Trial, ScreenAction, ScreenAnalysis, ScreenEdit
from app.service.companion_scheduler import CompanionError
from app.service.perception import PerceptionError
from app.service.owner_topics import TopicSettings
from app.schemas.desktop import TopicSharingEdit
from app.domain.conversation import MessageConflict
from app.schemas.cognition import BudgetPreview, ConsentChange
from app.service.companion_cognition import CognitionSettings, budget_preview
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

    sharing = TopicSettings(scheduler.sessions, scheduler.app_id)

    cognition = CognitionSettings(scheduler.sessions, scheduler.app_id)

    @api.get("/companion/cognition")
    def cognition_scope():
        return cognition.read()

    @api.put("/companion/cognition")
    def save_cognition(edit: ConsentChange):
        try:
            return cognition.save(edit)
        except MessageConflict as error:
            raise HTTPException(409, str(error)) from None

    @api.post("/companion/context-budget")
    def preview_budget(edit: BudgetPreview):
        return budget_preview(edit)

    @api.get("/companion/decisions")
    def decisions():
        return scheduler.decisions()

    @api.post("/companion/simulate")
    def simulate(inputs: Simulation):
        return inputs.run()

    @api.get("/companion/sharing")
    def topic_policy():
        return sharing.read()

    @api.put("/companion/sharing")
    def set_topic_policy(edit: TopicSharingEdit):
        try:
            return sharing.save(edit)
        except MessageConflict as error:
            raise HTTPException(409, str(error)) from None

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
