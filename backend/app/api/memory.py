from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import FileResponse
from app.schemas.memory import (
    BackupTimer,
    Consent,
    CreatePreference,
    EditPreference,
    ExportRequest,
    RestoreRequest,
)
from app.service.preference_memory import MemoryProblem
from app.schemas.memory import ArchiveError
from .routes import bearer


def memory_routes(engine, archives, token):
    pages = APIRouter()

    @pages.get("/assets/memory-settings.js", include_in_schema=False)
    def settings_script():
        return FileResponse(Path(__file__).with_name("memory-settings.js"), media_type="text/javascript")

    def private(response: Response):
        response.headers["Cache-Control"] = "no-store"

    api = APIRouter(prefix="/v1/settings/memory", dependencies=[Depends(bearer(token)), Depends(private)])

    def call(fn, *args):
        try:
            return fn(*args)
        except (ArchiveError, MemoryProblem) as error:
            raise HTTPException(409, str(error)) from None

    @api.get("")
    def state():
        return engine.state()

    @api.put("/grant")
    def consent(edit: Consent):
        return call(engine.consent, edit)

    @api.post("/records")
    def create(edit: CreatePreference):
        return call(engine.add, edit)

    @api.get("/records/{id}")
    def detail(id: str):
        return call(engine.detail, id)

    @api.patch("/records/{id}")
    def change(id: str, edit: EditPreference):
        return call(engine.change, id, edit)

    @api.get("/backups")
    def history():
        return archives.history()

    @api.post("/backups")
    def export(edit: ExportRequest):
        return call(archives.export, edit.password.get_secret_value())

    @api.get("/backups/{id}")
    def download(id: str):
        return {"archive": call(archives.download, id)}

    @api.put("/schedule")
    def schedule(edit: BackupTimer):
        return call(archives.schedule, edit)

    @api.post("/restore/preview")
    def preview(edit: RestoreRequest):
        return call(archives.restore, edit)

    @api.post("/restore/apply")
    def restore(edit: RestoreRequest):
        return call(archives.restore, edit, True)

    @api.post("/backups/{id}/rollback")
    def rollback(id: str, edit: ExportRequest):
        return call(archives.rollback, id, edit.password.get_secret_value())

    pages.include_router(api)
    return pages
