"""Durable backend authorization and at-most-once submission for a reviewed external capability."""

from time import monotonic, sleep

from app.crud import delegations as records
from app.models.delegation import Delegation
from app.schemas.delegation import ExternalToolError
from app.service.tool_executor import failure
from app.skills.tools import Empty, Tool


class Delegations:
    def __init__(self, sessions, adapter):
        self.sessions, self.adapter = sessions, adapter
        spec = adapter.definition
        self.tool = Tool(
            spec.name,
            spec.version,
            spec.description,
            Empty,
            spec.outputs,
            None,
            "verified_owner",
            timeout=spec.timeout,
            risk="read_only",
            idempotency="lookup_only",
        )

    def grant(self, db, *, shared=False):
        return records.grant(db, self.tool.name, shared=shared)

    def allowed(self, db, audit, *, feedback=False):
        if not audit.owner_match or audit.audience != "owner_direct" or not audit.official_direct:
            return frozenset()
        policy = self.grant(db, shared=feedback)
        return frozenset([self.tool.name]) if policy.enabled else frozenset()

    def validate_feedback(self, db, calls):
        policy = self.grant(db, shared=True)
        for call in calls:
            row = records.for_call(db, call.run_id, call.call_id)
            if not row or not policy.enabled or row.grant_revision != policy.revision:
                return False
        try:
            self.adapter.discover()
        except ExternalToolError:
            return False
        return True

    def settings(self, probe=False):
        with self.sessions() as db:
            grant = self.grant(db)
            data = {
                "enabled": grant.enabled,
                "revision": grant.revision,
                "name": self.tool.name,
                "version": self.tool.version,
                "scope": "owner_direct",
                "risk": self.tool.risk,
                "connection": "unchecked" if grant.enabled else "disabled",
                "tasks": records.recent(db),
            }
        if probe and data["enabled"]:
            try:
                self.adapter.discover()
                data["connection"] = "ready"
            except ExternalToolError as error:
                data["connection"] = str(error)
        return data

    def configure(self, edit):
        with self.sessions.begin() as db:
            row = records.grant(db, self.tool.name, edit=True)
            if row.revision != edit.revision:
                raise ValueError("configuration_changed")
            if row.enabled != edit.enabled:
                row.enabled = edit.enabled
                row.revision += 1
        return self.settings()

    def save(self, key, state, **fields):
        with self.sessions.begin() as db:
            return records.record(db, key, state, **fields)

    def apply_reply(self, row, reply, *, cancel=None):
        if row.external_id and reply.external_id != row.external_id:
            raise ExternalToolError("invalid_executor_reply")
        result = reply.result.model_dump() if reply.result else None
        return self.save(
            row.id,
            reply.state,
            native=reply.external_id,
            result=result,
            cancel=cancel,
            error={
                "failed": "external_failed",
                "killed": "external_cancelled",
                "unknown": "external_outcome_unknown",
            }.get(reply.state),
        )

    def reconcile(self, row):
        try:
            return self.apply_reply(row, self.adapter.job("lookup", row.id))
        except ExternalToolError as error:
            return self.save(row.id, "unknown", error=str(error))

    def stop(self, row, reason):
        # Only the already-issued opaque delegation key may be cancelled, even after a local revoke.
        try:
            reply = self.adapter.job("cancel", row.id)
            if reply.state == "stopping":
                until = monotonic() + 0.7
                while reply.state == "stopping" and monotonic() < until:
                    sleep(0.04)
                    reply = self.adapter.job("lookup", row.id)
            verdict = {
                "killed": "confirmed",
                "completed": "already_completed",
                "failed": "already_failed",
                "stopping": "requested",
            }.get(reply.state, "unknown")
            if row.external_id and reply.external_id != row.external_id:
                raise ExternalToolError("invalid_executor_reply")
            result = reply.result.model_dump() if reply.result else None
            return self.save(
                row.id,
                reply.state,
                native=reply.external_id,
                result=result,
                error=None if reply.state == "completed" else reason,
                cancel=verdict,
            )
        except ExternalToolError as error:
            return self.save(row.id, "unknown", error=reason, cancel=str(error))

    def settle_interrupted(self, run_id, reason):
        with self.sessions() as db:
            pending = records.unsettled(db, run_id)
        for row in pending:
            if row.cancel_result is None:
                self.stop(row, reason)

    def authorized(self, db, row):
        grant = self.grant(db, shared=True)
        return grant.enabled and grant.revision == row.grant_revision

    def execute(self, tool, scope, control, call_id):
        if tool != self.tool or not tool.allowed(scope) or not call_id:
            return failure("permission_denied")
        try:
            with self.sessions.begin() as db:
                row, submit = records.reserve(db, control.run_id, call_id, tool.name)
        except PermissionError as error:
            return failure(str(error))
        deadline = monotonic() + tool.timeout
        while True:
            try:
                control.check()
            except Exception as error:
                self.stop(row, str(error))
                raise
            if monotonic() >= deadline:
                self.stop(row, "tool_timeout")
                return failure("tool_timeout")
            if row.state == "completed":
                return {"ok": True, "data": row.result}
            if row.state in {"failed", "killed"}:
                return failure(row.error or "external_failed")
            try:
                with self.sessions.begin() as db:
                    allowed = self.authorized(db, row)
                    if allowed and submit:
                        self.adapter.discover()
                        reply = self.adapter.job("submit", row.id)
                    elif allowed:
                        reply = self.adapter.job("lookup", row.id)
                if not allowed:
                    self.stop(row, "authorization_revoked")
                    return failure("authorization_revoked")
                row = self.apply_reply(row, reply)
                if row.state == "unknown":
                    return failure("external_outcome_unknown")
            except ExternalToolError as error:
                if submit and str(error) in {
                    "executor_unavailable",
                    "pairing_denied",
                    "unsupported_capability",
                }:
                    self.save(row.id, "failed", error=str(error))
                    return failure(str(error))
                # A lost POST response may hide a successful native submission. Only look up its original key.
                row = self.reconcile(row)
                if row.state == "unknown":
                    return failure("external_outcome_unknown")
            submit = False
            if row.state not in {"completed", "failed", "killed"}:
                sleep(0.075)

    def inspect(self, key, *, cancel=False):
        with self.sessions() as db:
            row = db.get(Delegation, key)
            if not row:
                raise KeyError(key)
            if row.state in {"completed", "failed", "killed"}:
                return records.summary(row)
            if not cancel and not self.grant(db).enabled:
                raise ValueError("external_tools_disabled")
        updated = self.stop(row, "admin_cancelled") if cancel else self.reconcile(row)
        return records.summary(updated)
