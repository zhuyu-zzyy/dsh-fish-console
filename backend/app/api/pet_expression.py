from fastapi import APIRouter, Depends, HTTPException, Request, Response

from app.api.emotion_dialogue import actor
from app.api.emotions import call
from app.schemas.desktop import Action, Appearance, AppearanceEdit
from app.schemas.pet_expression import FollowSelection, PreviewAction, WindowAppearance
from app.service.desktop import DesktopConflict


def pet_expression_routes(studio, desktop, edit_auth, assets, *, preview=False):
    def private(response: Response):
        response.headers["Cache-Control"] = "no-store"

    api = APIRouter(
        prefix="/v1/settings/emotions/preview-pet" if preview else "/v1/settings/emotions/pet",
        dependencies=[Depends(edit_auth), Depends(private)],
    )

    @api.get("")
    def state():
        current = desktop.state()
        return {
            **studio.status(),
            "revision": current["revision"],
            "appearance": current["options"],
            "window": current["window"],
            "scenes": studio.capabilities(assets),
        }

    @api.get("/frame")
    def frame():
        return desktop.window_state()

    @api.post("/preview")
    def preview(body: PreviewAction, request: Request):
        return call(studio.apply, actor(request), body)

    @api.put("/follow")
    def follow(body: FollowSelection):
        return call(studio.follow, body)

    @api.put("/appearance")
    def save(body: WindowAppearance):
        old = desktop.state()["options"]
        values = {k: old[k] for k in Appearance.model_fields}
        values.update(body.model_dump(exclude={"revision"}))
        try:
            revision = desktop.save(
                AppearanceEdit(revision=body.revision, appearance=Appearance(**values))
            )
        except DesktopConflict as error:
            raise HTTPException(409, str(error)) from None
        return {"revision": revision}

    @api.post("/window/{action}")
    def window(action: Action):
        try:
            return desktop.window.action(action)
        except (ValueError, OSError) as error:
            raise HTTPException(503, "开发桌宠窗口操作失败") from error

    return api
