import asyncio
import json
import secrets
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool

from app.domain.conversation import MessageConflict
from app.schemas.chat import InboundMessage, MessageView, Receipt, RoomView, RunView
from app.service.monitor_sessions import MonitorSessions, REMEMBER_SECONDS
from .browser import (ADMIN_PATH, COOKIE_NAME, MANAGER_COOKIE, MANAGER_PATH, browser_id, browser_routes,
                      clear_session_cookie, local_page, same_origin_write, set_session_cookie)


def bearer(expected: str, browser_sessions: MonitorSessions | None = None):
    def check(request: Request, authorization: str = Header(default="")):
        if not expected:
            raise HTTPException(403, "access_not_configured")
        if not authorization and browser_sessions and browser_sessions.active(request.cookies.get(COOKIE_NAME)):
            return
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not secrets.compare_digest(token.encode(), expected.encode()):
            raise HTTPException(401, "invalid_token", headers={"WWW-Authenticate": "Bearer"})
    return check


def settings_auth(expected, browser_sessions):
    manual = bearer(expected)

    def check(request: Request, authorization: str = Header(default="")):
        if authorization or not expected:
            return manual(request, authorization)
        manager = request.cookies.get(MANAGER_COOKIE)
        if manager and request.method not in {"GET", "HEAD"}:
            same_origin_write(request)
        if local_page(request) and browser_sessions.manages(manager, browser_id(request)):
            return
        raise HTTPException(401, "settings_session_required")

    return check


def routes(chat, ingest_token: str, admin_token: str, browser_sessions: MonitorSessions, settings_token: str):
    router = APIRouter()

    def no_cache(response: Response):
        response.headers["Cache-Control"] = "no-store"

    def private_view(request: Request, token: str = Header(default="", alias="X-Fish-Settings-Token"),
                     grant: str = Header(default="", alias="X-Fish-Private-View")):
        if grant:
            if local_page(request) and browser_sessions.can_reveal(request.cookies.get(MANAGER_COOKIE), grant, browser_id(request)):
                return True
            raise HTTPException(403, "private_view_expired")
        if not token:
            return False
        if not settings_token or not secrets.compare_digest(token.encode(), settings_token.encode()):
            raise HTTPException(403, "private_view_not_authorized")
        return True

    admin = APIRouter(prefix=ADMIN_PATH, dependencies=[Depends(bearer(admin_token, browser_sessions)), Depends(no_cache)])

    @router.get("/assets/browser-session.js", include_in_schema=False)
    def browser_script():
        return FileResponse(Path(__file__).with_name("browser-session.js"), media_type="text/javascript",
                            headers={"Cache-Control": "no-cache"})

    # Keep the original public stylesheet URL working, including on pre-emotion schemas.
    @router.get("/assets/emotions.css", include_in_schema=False)
    def console_stylesheet():
        return FileResponse(Path(__file__).with_name("emotions.css"), media_type="text/css",
                            headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
                                     "X-Frame-Options": "DENY"})

    @router.get("/health")
    def health(request: Request):
        return {"status": "ok", "version": request.app.version, "build": request.app.state.build,
                "schema_revision": request.app.state.schema_revision}

    @router.get("/", include_in_schema=False)
    def home():
        return RedirectResponse("/admin?channel=qq", status_code=302)

    @router.get("/admin", include_in_schema=False)
    def dashboard():
        return FileResponse(Path(__file__).with_name("monitor.html"), headers={
            "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY"
        })

    @router.post(ADMIN_PATH + "/session", dependencies=[Depends(bearer(admin_token))], status_code=204)
    def login(request: Request, remember: bool = Body(embed=True)):
        manager = request.cookies.get(MANAGER_COOKIE)
        if manager:
            same_origin_write(request)
            browser_sessions.revoke(manager=manager)
        value = browser_sessions.issue(remember, request.cookies.get(COOKIE_NAME))
        response = Response(status_code=204, headers={"Cache-Control": "no-store"})
        set_session_cookie(response, request, COOKIE_NAME, ADMIN_PATH, value, REMEMBER_SECONDS if remember else None)
        if manager:
            clear_session_cookie(response, request, MANAGER_COOKIE, MANAGER_PATH)
        return response

    @router.delete(ADMIN_PATH + "/session", status_code=204)
    def logout(request: Request):
        manager = request.cookies.get(MANAGER_COOKIE)
        if manager:
            same_origin_write(request)
        browser_sessions.revoke(request.cookies.get(COOKIE_NAME), manager)
        response = Response(status_code=204, headers={"Cache-Control": "no-store"})
        clear_session_cookie(response, request, COOKIE_NAME, ADMIN_PATH)
        clear_session_cookie(response, request, MANAGER_COOKIE, MANAGER_PATH)
        return response

    @router.post("/v1/simulator/messages", response_model=Receipt, status_code=202, dependencies=[Depends(bearer(ingest_token))])
    def receive(event: InboundMessage):
        try:
            return chat.receive(event)
        except MessageConflict as error:
            raise HTTPException(409, str(error)) from error

    @admin.get("/conversations", response_model=list[RoomView])
    def conversations(after: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=200),
                      channel: Literal["qq", "simulator"] | None = None, private: bool = Depends(private_view)):
        return chat.rooms(after, limit, channel, private_content=private)

    @admin.get("/channels/qq")
    def qq_status():
        return chat.qq_status()

    @admin.get("/conversations/{room_id}/messages", response_model=list[MessageView])
    def messages(room_id: int, after: int = Query(0, ge=0), limit: int = Query(100, ge=1, le=200),
                 private: bool = Depends(private_view)):
        rows = chat.messages(room_id, after, limit, private_content=private)
        if rows is None:
            raise HTTPException(404, "conversation_not_found")
        return rows

    @admin.get("/runs/{run_id}", response_model=RunView)
    def run_detail(run_id: int, private: bool = Depends(private_view)):
        value = chat.run(run_id, private_content=private)
        if value is None:
            raise HTTPException(404, "run_not_found")
        return value

    @router.get(ADMIN_PATH + "/events", dependencies=[Depends(bearer(admin_token))])
    async def stream(request: Request, after: int = Query(0, ge=0),
                     last_event_id: int | None = Header(None, ge=0, alias="Last-Event-ID")):
        async def feed():
            cursor = last_event_id if last_event_id is not None else after
            while not await request.is_disconnected():
                rows = await run_in_threadpool(chat.events, cursor)
                for row in rows:
                    cursor = row["id"]
                    yield f"id: {cursor}\nevent: reply.status\ndata: {json.dumps(row)}\n\n"
                if not rows:
                    yield ": keep-alive\n\n"
                    await asyncio.sleep(1)
        return StreamingResponse(feed(), media_type="text/event-stream", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    router.include_router(browser_routes(browser_sessions))
    router.include_router(admin)
    return router
