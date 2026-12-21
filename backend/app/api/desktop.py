import asyncio
import json
from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool
from app.domain.conversation import MessageConflict
from app.schemas.desktop import Action, AppearanceEdit, DesktopMessage, LegacyAppearance, PetEdit
from app.schemas.chat import Receipt
from app.schemas.desktop import CaptionReceipt
from app.service.owner_topics import TopicSettings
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

    if not preview and desktop.chat:
        def native(request):
            return request.client and request.client.host in {"127.0.0.1", "::1"} and "origin" not in request.headers

        @live.get("/topics")
        def topics(request: Request):
            if not native(request):
                raise HTTPException(403, "native_device_required")
            return TopicSettings(desktop.sessions, desktop.app_id).read()

        @live.post("/captions")
        def caption(data: CaptionReceipt, request: Request):
            if not native(request):
                raise HTTPException(403, "native_device_required")
            try:
                desktop.caption(data)
                return {"recorded": True}
            except DesktopConflict as error:
                raise HTTPException(409, str(error)) from None

        @live.post("/messages", response_model=Receipt, status_code=202)
        def submit(entry: DesktopMessage, request: Request):
            if not native(request) or not desktop.window.confirms_input(entry.intent()):
                raise HTTPException(403, "native_input_required")
            try:
                return desktop.chat.receive_desktop(entry)
            except MessageConflict as error:
                raise HTTPException(409, str(error)) from None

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
