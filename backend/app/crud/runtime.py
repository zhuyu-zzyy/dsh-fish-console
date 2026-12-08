from sqlalchemy import func, literal, select, union_all, update
from sqlalchemy.dialects.postgresql import insert

from app.models.chat import RunEvent, StreamCursor
from app.models.runtime import GatewayProfile, InferenceStep, RuntimeEvent, RuntimeTask, ToolExecution
from app.utils.clock import now


TERMINAL = {"completed", "failed", "cancelled", "timed_out"}


def emit(db, run_id, kind, **details):
    # Share the original transactional SSE allocator. IDs follow commit order across both event streams.
    seq = db.scalar(
        update(StreamCursor)
        .where(StreamCursor.id == 1)
        .values(value=StreamCursor.value + 1)
        .returning(StreamCursor.value)
    )
    db.add(RuntimeEvent(id=seq, run_id=run_id, kind=kind, at=now(), details=details))


def ensure_task(db, run_id):
    created = db.scalar(
        insert(RuntimeTask)
        .values(run_id=run_id, state="pending", rounds=0, tool_count=0, tokens=0, cancel_requested=False)
        .on_conflict_do_nothing()
        .returning(RuntimeTask.run_id)
    )
    if created is not None:
        emit(db, run_id, "task.state", state="pending")


def locked_task(db, run_id):
    return db.scalar(
        select(RuntimeTask)
        .where(RuntimeTask.run_id == run_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )


def state(db, task, value, error=None):
    if task.state != value or task.error != error:
        task.state, task.error = value, error
        emit(db, task.run_id, "task.state", state=value, error=error)


def cancel(db, run_id):
    task = locked_task(db, run_id)
    if task is None:
        raise KeyError(run_id)
    if task.state == "cancelled" or task.cancel_requested:
        return {"state": task.state, "cancel_requested": True}
    if task.state in TERMINAL:
        raise ValueError("task_already_terminal")
    task.cancel_requested = True
    emit(db, run_id, "task.cancel_requested")
    return {"state": task.state, "cancel_requested": True}


def calls(db, run_id):
    return list(
        db.scalars(
            select(ToolExecution)
            .where(ToolExecution.run_id == run_id)
            .order_by(ToolExecution.round, ToolExecution.position)
        )
    )


def profile(db, key, *, lock=False):
    if key is None:
        return None
    if lock:
        db.execute(insert(GatewayProfile).values(key=key, features={}, evidence={}).on_conflict_do_nothing())
        return db.get_one(GatewayProfile, key, with_for_update=True, populate_existing=True)
    return db.get(GatewayProfile, key)


def save_capabilities(db, key, result):
    row = profile(db, key, lock=True)
    # Text and image probes record independent evidence under the same gateway/configuration key.
    row.features = {**row.features, **result["features"]}
    row.evidence = {**row.evidence, "checked_at": result["checked_at"], "results": result["evidence"]}


def view(db, run_id):
    row = db.get(RuntimeTask, run_id)
    if not row:
        return None
    steps = db.scalars(select(InferenceStep).where(InferenceStep.run_id == run_id).order_by(InferenceStep.number))
    return {
        "run_id": run_id,
        "state": row.state,
        "cancel_requested": row.cancel_requested,
        "required_tool": row.required_tool,
        "error": row.error,
        "rounds": row.rounds,
        "tool_count": row.tool_count,
        "tokens": row.tokens,
        "deadline": row.deadline,
        "steps": [
            {"round": s.number, "state": s.state, "reserved": s.reserved, "charged": s.charged, "error": s.error}
            for s in steps
        ],
        "tools": [
            {
                "id": c.call_id,
                "round": c.round,
                "name": c.name,
                "version": c.version,
                "state": c.state,
                "attempts": c.attempts,
                "error": c.error,
            }
            for c in calls(db, run_id)
        ],
    }


def events(db, after, run_id=None, limit=100):
    # One PostgreSQL snapshot for both streams prevents a late commit from falling behind the cursor.
    runtime = select(
        RuntimeEvent.id, RuntimeEvent.run_id, RuntimeEvent.kind, RuntimeEvent.at, RuntimeEvent.details
    )
    status = select(
        RunEvent.id,
        RunEvent.run_id,
        literal("reply.status"),
        RunEvent.at,
        func.json_build_object("status", RunEvent.status, "conversation_id", RunEvent.room_id),
    )
    runtime, status = runtime.where(RuntimeEvent.id > after), status.where(RunEvent.id > after)
    if run_id is not None:
        runtime = runtime.where(RuntimeEvent.run_id == run_id)
        status = status.where(RunEvent.run_id == run_id)
    stream = union_all(runtime, status).subquery()
    return [
        {"id": seq, "run_id": rid, "kind": kind, "at": at.isoformat(), "data": data}
        for seq, rid, kind, at, data in db.execute(select(stream).order_by(stream.c.id).limit(limit))
    ]
