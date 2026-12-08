from uuid import uuid4

from sqlalchemy import select, update
from app.crud import runtime
from app.models.delegation import Delegation, ExternalGrant
from app.models.identity import RunIdentity
from app.schemas.delegation import ExternalToolError
from app.utils.clock import now


def grant(db, name, *, shared=False, edit=False):
    statement = select(ExternalGrant).where(ExternalGrant.name == name)
    if shared or edit:
        statement = statement.with_for_update(read=shared and not edit)
    return db.scalars(statement.execution_options(populate_existing=True)).one()


def revoke_owner_grants(db):
    db.execute(update(ExternalGrant).where(ExternalGrant.enabled.is_(True))
               .values(enabled=False, revision=ExternalGrant.revision + 1))


def for_call(db, run_id, call_id):
    return db.scalar(select(Delegation).filter_by(run_id=run_id, call_id=call_id))


def reserve(db, run_id, call_id, tool):
    policy = grant(db, tool, shared=True)
    identity = db.get_one(RunIdentity, run_id)
    if (
        not policy.enabled
        or not identity.owner_match
        or not identity.official_direct
        or identity.audience != "owner_direct"
    ):
        raise PermissionError("external_permission_denied")
    previous = for_call(db, run_id, call_id)
    if previous:
        if previous.grant_revision != policy.revision:
            raise PermissionError("authorization_revoked")
        return previous, False
    uncertain = db.scalar(
        select(Delegation.id)
        .filter_by(run_id=run_id, tool=tool)
        .where(Delegation.state.in_(("submitting", "running", "stopping", "unknown")))
        .limit(1)
    )
    if uncertain:
        raise PermissionError("previous_submission_unresolved")
    row = Delegation(
        id=str(uuid4()),
        run_id=run_id,
        call_id=call_id,
        tool=tool,
        grant_revision=policy.revision,
        room_id=identity.room_id,
        principal_id=identity.principal_id,
        audience=identity.audience,
        state="submitting",
        started_at=now(),
        updated_at=now(),
    )
    db.add(row)
    runtime.emit(db, run_id, "external.reserved", delegation=row.id, name=tool, grant_revision=policy.revision)
    return row, True


def record(db, key, state, *, native=None, result=None, error=None, cancel=None):
    row = db.get_one(Delegation, key, with_for_update=True, populate_existing=True)
    if native and row.external_id and native != row.external_id:
        raise ExternalToolError("invalid_executor_reply")
    if row.state in {"completed", "failed", "killed"}:
        if cancel is not None and row.cancel_result is None:
            row.cancel_result = {
                "completed": "already_completed",
                "failed": "already_failed",
                "killed": "confirmed",
            }[row.state]
            runtime.emit(db, row.run_id, "external.cancel", delegation=key, cancel=row.cancel_result)
        return row
    if row.state == "stopping" and state == "running":
        return row
    changes = (
        state != row.state
        or (native and not row.external_id)
        or error != row.error
        or (cancel is not None and cancel != row.cancel_result)
    )
    if changes:
        row.state = state
        row.external_id = native or row.external_id
        row.result = result
        row.error = error
        if cancel is not None:
            row.cancel_result = cancel
        row.updated_at = now()
        runtime.emit(
            db, row.run_id, "external.state", delegation=key, state=state, error=error, cancel=row.cancel_result
        )
    return row


def summary(row):
    duration = (
        row.updated_at if row.state not in {"running", "submitting", "stopping"} else now()
    ) - row.started_at
    return {
        "id": row.id,
        "run_id": row.run_id,
        "call_id": row.call_id,
        "conversation_id": row.room_id,
        "audience": row.audience,
        "scope_revision": row.grant_revision,
        "tool": row.tool,
        "external_id": row.external_id,
        "state": row.state,
        "error": row.error,
        "cancel_result": row.cancel_result,
        "elapsed_ms": max(0, round(duration.total_seconds() * 1000)),
    }


def unsettled(db, run_id):
    return list(
        db.scalars(
            select(Delegation)
            .filter_by(run_id=run_id)
            .where(Delegation.state.in_(("submitting", "running", "stopping", "unknown")))
        )
    )


def recent(db):
    return [
        summary(row) for row in db.scalars(select(Delegation).order_by(Delegation.started_at.desc()).limit(30))
    ]
