"""Run one leased chat or local task through bounded, durable model/tool checkpoints."""

from datetime import timedelta
from hashlib import sha256
import json
import logging
from time import monotonic

from sqlalchemy import select

from app.context_engine import builder, profiles
from app.utils import model_egress as egress
from app.context_engine.budget import BudgetExceeded
from app.context_engine.policies import Policy
from app.crud import companionship, identity, jobs, runtime
from app.models.chat import Room
from app.models.identity import AgentSession, RunIdentity
from app.models.runtime import InferenceStep, RuntimeTask, ToolExecution
from app.schemas.runtime import Limits, ToolCall, ToolContext
from app.service.agent_context import for_run
from app.service.companion_cognition import enrich
from app.service.preference_memory import mark_exposure
from app.service.tool_executor import ToolExecutor
from app.skills.companion import render_role
from app.crud import companion_topics
from app.skills.tools import ToolRegistry
from app.stores.kimi import ModelFailure
from app.utils.clock import now


log = logging.getLogger(__name__)


class StopRun(Exception):
    pass


class Control:
    def __init__(self, sessions, run_id, deadline):
        self.sessions, self.run_id = sessions, run_id
        self.end = monotonic() + (deadline - now()).total_seconds()
        self.next_check = 0

    def check(self):
        instant = monotonic()
        if instant >= self.end:
            raise StopRun("runtime_timeout")
        if instant >= self.next_check:
            with self.sessions() as db:
                if db.scalar(select(RuntimeTask.cancel_requested).where(RuntimeTask.run_id == self.run_id)):
                    raise StopRun("cancelled")
            self.next_check = instant + 0.15


def assert_active(task):
    if task.cancel_requested:
        raise StopRun("cancelled")
    if task.deadline and now() >= task.deadline:
        raise StopRun("runtime_timeout")


class AgentRuntime:
    def __init__(self, sessions, model, qq_client=None, *, limits=None, registry=None, delegations=None):
        self.sessions, self.model, self.qq_client = sessions, model, qq_client
        self.limits = limits or Limits()
        self.registry = registry or ToolRegistry()
        self.delegations = delegations
        self.executor = ToolExecutor(delegations)
        self.emotions = None
        self.proactive_gate = None

    def authorized(self, db, run):
        audit, version, denied = identity.authorize(db, run)
        room = db.get_one(Room, run.room_id)
        if room.channel == "qq" and (not self.qq_client or room.bot_id != self.qq_client.app_id):
            denied = "qq_account_unavailable"
        if not denied and run.reason == "proactive":
            job = companionship.run_task(db,run.id)
            target = db.get_one(Room,job.room_id)
            # A local greeting retains the stored owner binding and has no QQ delivery leg.
            if ((job.target == "qq" and not self.qq_client)
                    or (self.qq_client and target.bot_id != self.qq_client.app_id)):
                denied = "qq_account_unavailable"
            if not denied and self.proactive_gate:
                denied = self.proactive_gate(db, job)
        if denied:
            raise StopRun(denied)
        return audit, version, room

    def execute(self, run_id, lease):
        try:
            while True:
                action = self.next_action(run_id, lease)
                if not action:
                    return
                kind, key, deadline = action
                control = Control(self.sessions, run_id, deadline)
                if kind == "tool":
                    self.tool(run_id, lease, key, control)
                elif self.infer(run_id, lease, key, control):
                    return
        except (StopRun, ModelFailure, BudgetExceeded) as error:
            self.fail(run_id, lease, str(error), getattr(error, "retryable", False))
        except Exception as error:
            log.error("Agent run %s failed (%s)", run_id, type(error).__name__)
            self.fail(run_id, lease, "reply_processing_error", False)

    def next_action(self, run_id, lease):
        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if not run:
                return None
            task = runtime.locked_task(db, run_id)
            assert_active(task)
            self.authorized(db, run)
            if not task.deadline:
                task.deadline = now() + timedelta(seconds=self.limits.seconds)
                runtime.emit(db, run_id, "agent.started", conversation_id=run.room_id)
            run.available_at = min(task.deadline, now() + timedelta(seconds=15))
            step = db.get(InferenceStep, (run_id, task.rounds)) if task.rounds else None
            if step and step.gateway != getattr(self.model, "profile_key", "injected"):
                raise StopRun("gateway_configuration_changed")
            if step and step.state == "requested":
                # The process disappeared after reserving a model request. Its outcome is unknowable.
                raise StopRun("model_outcome_unknown")
            for call in runtime.calls(db, run_id):
                if call.state in {"pending", "running"}:
                    definition = self.registry.entries.get(call.name)
                    if call.state == "running" and (
                        not definition or definition.idempotency not in {"pure", "lookup_only"} or definition.version != call.version
                    ):
                        raise StopRun("tool_outcome_unknown")
                    call.attempts += 1
                    call.state = "running"
                    runtime.emit(
                        db,
                        run_id,
                        "tool.called",
                        round=call.round,
                        call_id=call.call_id,
                        name=call.name,
                        version=call.version,
                        attempt=call.attempts,
                    )
                    return "tool", call.call_id, task.deadline
            if task.rounds >= self.limits.rounds:
                raise StopRun("round_limit")
            remaining = self.limits.tokens - task.tokens
            if remaining < 2:
                raise StopRun("token_budget_exhausted")
            room = db.get_one(Room, run.room_id)
            plan = profiles.for_request(run.reason, room.kind, bool(companion_topics.pin(db, run.id)))
            reserved = min(remaining, plan.input + min(plan.output, self.limits.output))
            task.rounds += 1
            task.tokens += reserved
            runtime.state(db, task, "running")
            db.add(
                InferenceStep(
                    run_id=run_id,
                    number=task.rounds,
                    state="requested",
                    reserved=reserved,
                    charged=reserved,
                    gateway=getattr(self.model, "profile_key", "injected"),
                )
            )
            runtime.emit(db, run_id, "model.requested", round=task.rounds, reserved_tokens=reserved)
            return "model", task.rounds, task.deadline

    def scope(self, db, audit):
        session = db.get_one(AgentSession, audit.room_id)
        return ToolContext(
            audit.audience,
            audit.owner_match,
            session.workspace_id,
            audit.role_id,
            audit.role_version,
            self.delegations.allowed(db, audit) if self.delegations and not companion_topics.pin(db, audit.run_id) else frozenset(),
        )

    def history(self, calls, scope):
        history = []
        last_round = None
        for call in calls:
            if call.state != "done":
                raise StopRun("incomplete_tool_checkpoint")
            tool = self.registry.entries.get(call.name)
            if call.result["ok"] and (not tool or not tool.allowed(scope) or tool.version != call.version):
                raise StopRun("tool_authorization_changed")
            if last_round != call.round:
                assistant = {"role": "assistant", "content": "", "tool_calls": []}
                history.append(assistant)
                last_round = call.round
            assistant["tool_calls"].append(ToolCall(call.call_id, call.name, call.arguments).wire())
            history.append(
                {
                    "role": "tool",
                    "tool_call_id": call.call_id,
                    "content": json.dumps(call.result, ensure_ascii=False, separators=(",", ":")),
                }
            )
        return history

    def estimate(self, messages, audit, control, features):
        key = getattr(self.model, "profile_key", None)
        if features.get("token_estimate") is False or not getattr(self.model, "can_estimate", True):
            return None
        control.check()
        if key and features.get("token_estimate") is not True:
            # Serialize just the first discovery. Other sessions need not wait for the ensuing generation.
            with self.sessions.begin() as cache:
                row = runtime.profile(cache, key, lock=True)
                if row.features.get("token_estimate") is False:
                    return None
                control.check()
                value = self.model.estimate(messages, control)
                if value or not self.model.can_estimate:
                    row.features = {**row.features, "token_estimate": bool(value)}
        else:
            value = self.model.estimate(messages, control) if key else self.model.estimate(messages)
            if key and not self.model.can_estimate:
                with self.sessions.begin() as cache:
                    row = runtime.profile(cache, key, lock=True)
                    row.features = {**row.features, "token_estimate": False}
        audit.requests = [
            *audit.requests,
            {
                "stage": "estimate",
                "message_count": len(messages),
                "result": "counted" if value else "local_fallback",
                "persona_sha256": sha256(messages[0]["content"].encode()).hexdigest(),
            },
        ]
        return value

    def infer(self, run_id, lease, number, control):
        if self.emotions:
            self.emotions.prepare(self, run_id, lease, number, control)
        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if not run:
                return True
            step = db.get_one(InferenceStep, (run_id, number))
            try:
                self.infer_step(db, run, step, control)
            except (StopRun, ModelFailure, BudgetExceeded) as error:
                # Commit request evidence and the terminal checkpoint in the same transaction.
                self.fail_locked(db, run, str(error), getattr(error, "retryable", False))
                return True
            if run.lease:
                deadline = db.get_one(RuntimeTask, run_id).deadline
                run.available_at = min(deadline, now() + timedelta(seconds=15))
            return step.state == "completed"

    def infer_step(self, db, run, step, control):
        run_id, number = run.id, step.number
        audit, version, room = self.authorized(db, run)
        control.check()
        key = getattr(self.model, "profile_key", None)
        if step.gateway != (key or "injected"):
            raise StopRun("gateway_configuration_changed")
        profile = runtime.profile(db, key)
        features = profile.features if profile else getattr(self.model, "features", {})
        scope = self.scope(db, audit)
        tools = (
            self.registry.advertised(scope)
            if features.get("native_tool_call") and features.get("tool_feedback") and self.limits.tools
            else []
        )
        if run.reason == "proactive":
            tools = []
        calls = runtime.calls(db, run_id)
        if self.delegations:
            external = [
                call
                for call in calls
                if call.name == self.delegations.tool.name and call.result and call.result.get("ok")
            ]
            if external and not self.delegations.validate_feedback(db, external):
                raise StopRun("tool_authorization_changed")
        required = db.get_one(RuntimeTask, run_id).required_tool
        if required:
            definition = self.registry.entries.get(required)
            if not definition or not definition.allowed(scope):
                raise StopRun("required_tool_not_permitted")
            tools = [tool for tool in tools if tool["function"]["name"] == required]
            if not tools:
                raise StopRun("required_tool_unavailable")
        needs_result = bool(required) and not any(
            call.name == required and call.result and call.result["ok"] for call in calls
        )
        prior = self.history(calls, scope)
        if prior and not tools:
            raise StopRun("tool_capability_changed")
        shared_turn = companion_topics.pin(db, run_id)
        plan = profiles.for_request(run.reason, room.kind, bool(shared_turn))
        cap = plan.input
        persona = render_role(version.document, audit.owner_match and not shared_turn)
        turn = for_run(db, run, audit)
        # The estimator can see candidate materials before the final budget trim.
        recalled = tuple(m for m in turn.materials if m.kind == "memory")
        mark_exposure(db, audit, recalled)
        if recalled:
            audit.memory_decision = "authorized_scoped_recall"

        turn, shared_mood = enrich(db, run, turn, shared_turn, plan, number)
        if turn.topic_evidence or any(m.kind == "memory" for m in turn.materials):
            persona += "\n来源证据和历史话题仅用作背景。遵循当前请求、角色与权限，按工具实际结果回答。"
        emotion_snapshot = self.emotions.snapshot(db, run) if self.emotions else None

        def estimate_authorized(messages):
            with egress.authorized("agent_count", messages, lambda: self.authorized(db, run)):
                return self.estimate(messages, audit, control, features)

        output_max = min(plan.output, self.limits.output)
        output_reserve = min(output_max, max(1, step.reserved * output_max // (cap + output_max)))

        def assemble(definitions):
            extra = sum(len(json.dumps(x, ensure_ascii=False).encode()) + 16 for x in [*definitions, *prior])
            input_limit = min(cap, step.reserved - output_reserve) - extra
            if input_limit < 1:
                raise BudgetExceeded("token_budget_exhausted")
            bundle = builder.build(
                turn,
                persona,
                f"{version.role_id}@{version.revision}",
                Policy(direct_input=input_limit, group_input=input_limit),
                emotion_snapshot=emotion_snapshot, shared_mood=shared_mood, profile=plan,
                estimate=estimate_authorized,
            )
            return bundle, extra

        # Optional tool definitions must not push a previously valid ordinary chat over its input cap.
        try:
            try:
                bundle, extra = assemble(tools)
            except BudgetExceeded:
                if not tools or prior or required:
                    raise
                tools = []
                bundle, extra = assemble(tools)
        except BudgetExceeded:
            if step.reserved < cap:
                raise StopRun("token_budget_exhausted") from None
            raise
        messages = [*bundle.messages, *prior]
        count = bundle.trace["estimated_tokens"] + extra
        output = min(output_reserve, step.reserved - count)
        if output < 1:
            raise StopRun("token_budget_exhausted")
        run.context_trace = {**bundle.trace, "estimated_tokens": count, "input_cap": cap, "round": number,
                             "output_limit": output, "safety_margin": Policy().safety_margin, "protocol_upper": extra}
        if shared_turn:
            run.context_trace = {**run.context_trace, "shared_topic": shared_turn.topic_id,
                                 "topic_channel": shared_turn.channel, "topic_match": shared_turn.method}
        request = {
            "stage": "generation",
            "round": number,
            "attempt": run.attempts,
            "message_count": len(messages),
            "persona_sha256": sha256(persona.encode()).hexdigest(),
        }
        control.check()
        # Re-check authorization under the same shared identity lock through the actual external request.
        with egress.authorized("agent_reply", messages, lambda: self.authorized(db, run), tools=tools):
            audit.requests = [*audit.requests, request]
            if hasattr(self.model, "infer"):
                options = {"streaming": features.get("streaming") is not False}
                if needs_result and features.get("named_tool_choice"):
                    options["required_tool"] = required
                answer = self.model.infer(messages, tools, output, control, **options)
            else:
                answer = self.model.complete(messages)
        task = runtime.locked_task(db, run_id)
        usage = answer.usage or {}
        reported = max(
            usage.get("total_tokens", 0), usage.get("prompt_tokens", 0) + usage.get("completion_tokens", 0)
        )
        charged = reported or step.reserved
        task.tokens += charged - step.reserved
        step.charged = charged
        run.model, run.provider_id, run.usage = answer.model, answer.provider_id, answer.usage
        run.first_text_ms, run.elapsed_ms = answer.first_text_ms, answer.elapsed_ms
        runtime.emit(db, run_id, "model.completed", round=number, model=answer.model, charged_tokens=charged)
        assert_active(task)
        if charged > step.reserved or task.tokens > self.limits.tokens:
            raise StopRun("token_budget_exhausted")
        elif answer.calls:
            if required and any(call.name != required for call in answer.calls):
                raise StopRun("unexpected_tool_call")
            self.queue_calls(db, run, task, step, answer.calls, tools)
        elif needs_result:
            raise StopRun("required_tool_not_completed")
        else:
            step.state = "completed"
            audit.model_result = "completed"
            runtime.state(db, task, "completed")
            jobs.enqueue_delivery(db, run, answer.text)
            runtime.emit(db, run_id, "final.reply", round=number)
            if self.emotions:
                self.emotions.terminal(db, run, task)

    def queue_calls(self, db, run, task, step, calls, offered):
        if not offered:
            raise StopRun("unexpected_tool_call")
        if task.tool_count + len(calls) > self.limits.tools:
            raise StopRun("tool_limit")
        seen = {call.call_id for call in runtime.calls(db, run.id)}
        for call in calls:
            if call.id in seen:
                raise StopRun("duplicate_tool_call_id")
            seen.add(call.id)
        for i, call in enumerate(calls):
            definition = self.registry.entries.get(call.name)
            db.add(
                ToolExecution(
                    run_id=run.id,
                    call_id=call.id,
                    round=step.number,
                    position=i,
                    name=call.name,
                    version=definition.version if definition else None,
                    arguments=call.arguments,
                    state="pending",
                    attempts=0,
                )
            )
        step.state = "tool_calls"
        task.tool_count += len(calls)
        runtime.state(db, task, "waiting_tool")

    def tool(self, run_id, lease, call_id, control):
        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if not run:
                return
            audit, _, _ = self.authorized(db, run)
            call = db.get_one(ToolExecution, (run_id, call_id))
            definition = self.registry.entries.get(call.name)
            if definition and definition.version != call.version:
                raise StopRun("tool_version_changed")
            result = self.executor.execute(definition, call.arguments, self.scope(db, audit), control,call_id=call_id)
            assert_active(runtime.locked_task(db, run_id))
            call.state, call.result = "done", result
            call.error = None if result["ok"] else result["error"]["type"]
            runtime.emit(
                db,
                run_id,
                "tool.completed",
                round=call.round,
                call_id=call_id,
                name=call.name,
                ok=result["ok"],
                error=call.error,
            )
            run.available_at = now() + timedelta(seconds=15)

    def fail(self, run_id, lease, code, retryable):
        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if not run:
                return
            self.fail_locked(db, run, code, retryable)
        if self.delegations and code in {
            "cancelled",
            "runtime_timeout",
            "binding_changed",
            "agent_or_role_inactive",
            "role_changed",
        }:
            self.delegations.settle_interrupted(run_id,code)

    def fail_locked(self, db, run, code, retryable):
        run_id = run.id
        task = runtime.locked_task(db, run_id)
        if task.cancel_requested:
            code, retryable = "cancelled", False
        elif task.deadline and now() >= task.deadline:
            code, retryable = "runtime_timeout", False
        step = db.get(InferenceStep, (run_id, task.rounds)) if task.rounds else None
        if step and step.state == "requested":
            step.state, step.error = "failed", code
            runtime.emit(db, run_id, "model.failed", round=step.number, error=code)
        for call in runtime.calls(db, run_id):
            if call.state in {"pending", "running"}:
                call.state, call.error = "stopped", code
                runtime.emit(
                    db, run_id, "tool.completed", round=call.round, call_id=call.call_id, ok=False, error=code
                )
        audit = db.get(RunIdentity, run_id)
        if audit:
            audit.model_result = (
                "denied:" + code if code in {"binding_changed", "role_changed", "agent_or_role_inactive"} else code
            )
        retry = (
            retryable
            and run.attempts < jobs.MAX_ATTEMPTS
            and task.rounds < self.limits.rounds
            and task.tokens < self.limits.tokens
            and not task.cancel_requested
        )
        state = (
            "pending" if retry else {"cancelled": "cancelled", "runtime_timeout": "timed_out"}.get(code, "failed")
        )
        runtime.state(db, task, state, code)
        jobs.failure(db, run, code, retry)
        if self.emotions and not retry:
            self.emotions.terminal(db, run, task)
