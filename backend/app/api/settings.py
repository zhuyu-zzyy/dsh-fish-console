from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi.responses import FileResponse

from app.schemas.identity import AgentEdit, HomeEdit, Revision, RoleEdit
from app.service.agent_settings import SettingsConflict
from .routes import bearer


def settings_routes(service, token):
    pages = APIRouter()

    @pages.get("/settings", include_in_schema=False)
    def settings_page():
        return FileResponse(Path(__file__).with_name("settings.html"), headers={"Cache-Control": "no-store",
                            "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY"})

    def no_cache(response: Response):
        response.headers["Cache-Control"] = "no-store"

    protected = APIRouter(prefix="/v1/settings", dependencies=[Depends(bearer(token)), Depends(no_cache)])

    def call(fn, *args):
        try:
            return fn(*args)
        except SettingsConflict as error:
            raise HTTPException(409, str(error)) from None
        except KeyError:
            raise HTTPException(404, "角色或版本不存在") from None

    @protected.get("")
    def state():
        return service.state()

    @protected.put("/roles/{role_id}")
    def save(role_id: str, edit: RoleEdit):
        return call(service.update_role, role_id, edit)

    @protected.get("/roles/{role_id}/versions")
    def versions(role_id: str):
        return call(service.versions, role_id)

    @protected.get("/roles/{role_id}/versions/{revision}")
    def version(role_id: str, revision: int):
        return call(service.versions, role_id, revision)

    @protected.put("/agent")
    def agent(edit: AgentEdit):
        return call(service.update, "agent", edit)

    @protected.put("/home")
    def home(edit: HomeEdit):
        return call(service.update, "home", edit)

    @protected.post("/owner/pairing")
    def pair(edit: Revision):
        return call(service.pairing, edit)

    @protected.post("/owner/unbind")
    def unbind(edit: Revision):
        return call(service.update, "unbind", edit)

    pages.include_router(protected)
    return pages
