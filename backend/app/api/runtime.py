import asyncio
import json

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from starlette.concurrency import run_in_threadpool

from app.domain.conversation import MessageConflict
from app.schemas.chat import Receipt
from app.schemas.runtime import TaskRequest
from .routes import bearer


def runtime_routes(chat, tasks, admin_token, monitor_sessions, settings_token):
    api = APIRouter()
    reader = APIRouter(prefix="/v1/admin/runtime", dependencies=[Depends(bearer(admin_token, monitor_sessions))])
    writer = APIRouter(prefix="/v1/settings/tasks", dependencies=[Depends(bearer(settings_token))])

    @writer.post("", response_model=Receipt, status_code=202)
    def create(request: TaskRequest):
        try:
            return chat.submit_task(request)
        except MessageConflict as error:
            raise HTTPException(409, str(error)) from None

    @writer.post("/{run_id}/cancel", status_code=202)
    def cancel(run_id: int):
        try:
            return tasks.cancel(run_id)
        except KeyError:
            raise HTTPException(404, "task_not_found") from None
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @reader.get("/tasks/{run_id}")
    def detail(run_id: int):
        value = tasks.task(run_id)
        if value is None:
            raise HTTPException(404, "task_not_found")
        return value

    @reader.get("/tools")
    def registry():
        return tasks.registry.describe()

    @reader.get("/capabilities")
    def capabilities():
        return tasks.capabilities()

    @reader.get("/events")
    def events(
        after: int = Query(0, ge=0), run_id: int | None = Query(None, ge=1), limit: int = Query(100, ge=1, le=200)
    ):
        return tasks.events(after, run_id, limit)

    @reader.get("/stream")
    async def stream(
        request: Request,
        after: int = Query(0, ge=0),
        run_id: int | None = Query(None, ge=1),
        last: int | None = Header(None, ge=0, alias="Last-Event-ID"),
    ):
        async def feed():
            cursor = last if last is not None else after
            while not await request.is_disconnected():
                rows = await run_in_threadpool(tasks.events, cursor, run_id, 100)
                for row in rows:
                    cursor = row["id"]
                    yield f"id: {cursor}\nevent: {row['kind']}\ndata: {json.dumps(row)}\n\n"
                if not rows:
                    yield ": keep-alive\n\n"
                    await asyncio.sleep(1)

        return StreamingResponse(
            feed(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )

    api.include_router(reader)
    api.include_router(writer)
    return api
