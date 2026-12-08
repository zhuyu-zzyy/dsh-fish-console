from hashlib import sha256
import logging

from app.context_engine import builder
from app.context_engine.budget import BudgetExceeded
from app.crud import identity, jobs, qq
from app.enums.chat import RunStatus
from app.models.chat import Room
from app.service.agent_context import for_run
from app.skills.companion import render_role
from app.stores.kimi import ModelFailure
from app.stores.qq import QQError


log = logging.getLogger(__name__)


class ReplyService:
    def __init__(self, sessions, model, qq_client=None):
        self.sessions = sessions
        self.model = model
        self.qq_client = qq_client

    def step(self) -> bool:
        delivery = None
        with self.sessions.begin() as db:
            run = jobs.next_job(db)
            if run is None:
                return False
            if run.status == RunStatus.SENDING:
                qq.delivery_problem(db, run, "qq_send_lease_expired", uncertain=True)
                return True
            if run.status == RunStatus.PENDING_DELIVERY:
                room = db.get_one(Room, run.room_id)
                _, version, denied = identity.authorize(db, run)
                if denied:
                    jobs.failure(db, run, denied, False)
                    return True
                if room.channel == "simulator":
                    jobs.deliver_simulated(db, run, version.document["self_name"])
                    return True
                if room.channel != "qq" or not self.qq_client or room.bot_id != self.qq_client.app_id:
                    qq.delivery_problem(db, run, "qq_account_unavailable")
                    return True
                delivery = qq.claim_delivery(db, run, room)
            elif run.attempts >= jobs.MAX_ATTEMPTS:
                jobs.failure(db, run, "worker_lease_exhausted", False)
                return True
            else:
                run_id, lease = run.id, jobs.claim(db, run)

        if delivery:
            self.deliver_qq(delivery)
            return True

        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if not run:
                return True
            audit, version, denied = identity.authorize(db, run)
            room = db.get_one(Room, run.room_id)
            if room.channel == "qq" and (not self.qq_client or room.bot_id != self.qq_client.app_id):
                denied = "qq_account_unavailable"
            if denied:
                if audit:
                    audit.model_result = "denied:" + denied
                jobs.failure(db, run, denied, False)
                return True
            # The shared agent lock remains held across every estimate, generation and outbox write.
            # A concurrent settings transaction can take effect only before or after this authorized operation.
            def request_info(stage, messages):
                return {"stage": stage, "attempt": run.attempts, "message_count": len(messages),
                        "persona_sha256": sha256(messages[0]["content"].encode()).hexdigest()}

            def estimate(messages):
                if not getattr(self.model, "can_estimate", True):
                    return None
                value = self.model.estimate(messages)
                evidence = request_info("estimate", messages)
                evidence["result"] = "counted" if value else "local_fallback"
                audit.requests = [*audit.requests, evidence]
                return value
            try:
                turn = for_run(db, run, audit)
                persona = render_role(version.document, audit.owner_match)
                bundle = builder.build(turn, persona, f"{version.role_id}@{version.revision}", estimate=estimate)
                run.context_trace = bundle.trace
                audit.requests = [*audit.requests, request_info("generation", bundle.messages)]
                answer = self.model.complete(bundle.messages)
            except (BudgetExceeded, ModelFailure) as error:
                audit.model_result = str(error)
                jobs.failure(db, run, str(error), getattr(error, "retryable", False))
            except Exception as error:
                log.error("Reply run %s failed (%s)", run.id, type(error).__name__)
                audit.model_result = "reply_processing_error"
                jobs.failure(db, run, audit.model_result, False)
            else:
                audit.model_result = "completed"
                run.model, run.provider_id, run.usage = answer.model, answer.provider_id, answer.usage
                run.first_text_ms, run.elapsed_ms = answer.first_text_ms, answer.elapsed_ms
                jobs.enqueue_delivery(db, run, answer.text)
        return True

    def deliver_qq(self, delivery):
        with self.sessions.begin() as db:
            run = jobs.owned(db, delivery.run_id, delivery.lease, RunStatus.SENDING)
            if not run:
                return
            _, version, denied = identity.authorize(db, run)
            if denied:
                qq.delivery_problem(db, run, denied)
                return
            try:
                receipt = self.qq_client.send(delivery)
            except QQError as error:
                qq.delivery_problem(db, run, error.code, status=error.status, trace=error.trace,
                                    retryable=error.retryable, uncertain=error.uncertain)
                return
            qq.accepted(db, run, delivery, receipt, version.document["self_name"])
