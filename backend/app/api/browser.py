"""Browser sign-in for the local launcher. The launcher issues tickets outside HTTP."""
import os
from fastapi import APIRouter, Body, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from app.service.monitor_sessions import REMEMBER_SECONDS, REVEAL_SECONDS, MonitorSessions


ADMIN_PATH = "/v1/admin"
_COOKIE_SUFFIX = {"stage5": "_emotion5", "companion2": "_companion2", "companion3": "_companion3", "companion4": "_companion4", "rc1": "_rc1", "mac130": "_mac130", "mac130dev": "_mac130dev"}.get(os.getenv("FISH_STUDIO_COOKIES"), "")
COOKIE_NAME = "fish_monitor_session" + _COOKIE_SUFFIX
MANAGER_COOKIE = "fish_settings_session" + _COOKIE_SUFFIX
MANAGER_PATH = "/v1"
NO_STORE = {"Cache-Control": "no-store"}


def browser_id(request: Request):
    return request.headers.get("x-fish-browser", "")


def local_page(request: Request):
    return (request.url.hostname in {"localhost", "127.0.0.1", "::1"}
            and request.headers.get("sec-fetch-site") in {None, "none", "same-origin"}
            and request.headers.get("origin") in {None, str(request.base_url).rstrip("/")})


def same_origin_write(request: Request):
    if not local_page(request) or request.headers.get("origin") != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "same_origin_required")


def set_session_cookie(response, request, name, path, value, age=REMEMBER_SECONDS):
    response.set_cookie(name, value, max_age=age, path=path, httponly=True,
                        samesite="strict", secure=request.url.scheme == "https")


def clear_session_cookie(response, request, name, path):
    response.delete_cookie(name, path=path, httponly=True, samesite="strict", secure=request.url.scheme == "https")


def browser_routes(sessions: MonitorSessions):
    router = APIRouter(prefix="/v1/browser")

    @router.post("/session", status_code=204)
    def login(request: Request, ticket: str = Body(embed=True, min_length=43, max_length=43)):
        same_origin_write(request)
        pair = sessions.redeem(ticket, request.cookies.get(COOKIE_NAME), request.cookies.get(MANAGER_COOKIE), browser_id(request))
        if not pair:
            raise HTTPException(401, "launch_ticket_expired")
        reader, manager = pair
        response = Response(status_code=204, headers=NO_STORE)
        set_session_cookie(response, request, COOKIE_NAME, ADMIN_PATH, reader)
        if manager:
            set_session_cookie(response, request, MANAGER_COOKIE, MANAGER_PATH, manager)
        else:
            clear_session_cookie(response, request, MANAGER_COOKIE, MANAGER_PATH)
        return response

    @router.get("/session")
    def status(request: Request):
        allowed = local_page(request) and sessions.manages(request.cookies.get(MANAGER_COOKIE), browser_id(request))
        return JSONResponse({"can_manage": allowed}, headers=NO_STORE)

    @router.delete("/settings-session", status_code=204)
    def lock_settings(request: Request):
        same_origin_write(request)
        sessions.revoke(manager=request.cookies.get(MANAGER_COOKIE))
        response = Response(status_code=204, headers=NO_STORE)
        clear_session_cookie(response, request, MANAGER_COOKIE, MANAGER_PATH)
        return response

    @router.post("/private-view")
    def reveal(request: Request):
        same_origin_write(request)
        value = sessions.reveal(request.cookies.get(MANAGER_COOKIE), browser_id(request))
        if not value:
            raise HTTPException(403, "settings_session_required")
        return JSONResponse({"grant": value, "seconds": REVEAL_SECONDS}, headers=NO_STORE)

    @router.delete("/private-view", status_code=204)
    def hide(request: Request, grant: str = Header(default="", alias="X-Fish-Private-View")):
        same_origin_write(request)
        sessions.hide(request.cookies.get(MANAGER_COOKIE), grant, browser_id(request))
        return Response(status_code=204, headers=NO_STORE)

    return router
