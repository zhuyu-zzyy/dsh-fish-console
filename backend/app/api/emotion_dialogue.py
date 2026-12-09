from hashlib import sha256
from fastapi import APIRouter, Depends, Request, Response
from app.api.browser import MANAGER_COOKIE
from app.api.emotions import call
from app.schemas.emotion_dialogue import ConsentEdit, LabMessage, LabStart


def actor(request):
    principal = request.headers.get("authorization") or request.cookies.get(MANAGER_COOKIE, "")
    return sha256(principal.encode()).hexdigest()


def dialogue_routes(events, lab, edit_auth):
    def private(response: Response):
        response.headers["Cache-Control"] = "no-store"
    api = APIRouter(prefix="/v1/settings/emotions", dependencies=[Depends(edit_auth), Depends(private)])

    @api.get("/scopes/{key}/data-use")
    def uses(key: str):
        return call(events.consent, key)

    @api.put("/scopes/{key}/data-use")
    def edit(key: str, body: ConsentEdit):
        if body.persist is None:
            body = body.model_copy(update={"persist": False})
        return call(events.consent, key, body)

    @api.post("/dialogue")
    def start(body: LabStart, request: Request):
        return call(lab.start, actor(request), body.preset)

    @api.post("/dialogue/{key}/turns")
    def turn(key: str, body: LabMessage, request: Request):
        return call(lab.say, actor(request), key, body)

    @api.delete("/dialogue/{key}", status_code=204)
    def end(key: str, request: Request):
        call(lab.close, actor(request), key)
        return Response(status_code=204, headers={"Cache-Control":"no-store"})
    return api
