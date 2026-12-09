import asyncio
import json
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool
from app.schemas.desktop import Action, AppearanceEdit, LegacyAppearance, PetEdit
from app.service.desktop import DesktopConflict


def desktop_routes(desktop, authorize_settings, *, preview=False):
    router = APIRouter()
    admin = APIRouter(
        prefix="/v1/settings/desktop", dependencies=[Depends(authorize_settings)]
    )

    @admin.get("")
    def state():
        return desktop.state()

    def update(edit):
        try:
            return {"revision": desktop.save(edit)}
        except DesktopConflict as error:
            raise HTTPException(409, str(error)) from None

    @admin.put("")
    def save(edit: PetEdit):
        return update(edit)

    @admin.post("/import")
    def legacy(edit: LegacyAppearance):
        return update(edit)

    @admin.post("/window/{action}")
    def window(action: Action):
        try:
            return desktop.window.action(action)
        except (OSError, ValueError) as error:
            raise HTTPException(503, "桌宠操作失败，请检查本机窗口与日志") from error

    def device(authorization: str = Header(default="")):
        scheme, _, value = authorization.partition(" ")
        if scheme.lower() != "bearer" or not desktop.window.authenticated(value):
            raise HTTPException(401, "invalid_desktop_key")

    live = APIRouter(prefix="/v1/preview-desktop" if preview else "/v1/desktop", dependencies=[Depends(device)])

    @live.put("/appearance")
    def appearance(edit: AppearanceEdit):
        return update(edit)

    @live.get("/live")
    async def stream(request: Request):
        async def send():
            feed = desktop.live()
            idle = 0
            while not await request.is_disconnected():
                rows = await run_in_threadpool(feed.collect)
                for row in rows:
                    yield json.dumps(row, ensure_ascii=False) + "\n"
                if rows:
                    idle = 0
                elif idle % 5 == 0:
                    yield '{"kind":"heartbeat"}\n'
                idle += 1
                await asyncio.sleep(0.2)

        return StreamingResponse(
            send(),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )

    if not preview:
        router.include_router(admin)
    router.include_router(live)
    return router
