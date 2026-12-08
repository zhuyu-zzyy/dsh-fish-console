import logging

from app.context_engine import builder
from app.context_engine.budget import BudgetExceeded
from app.crud import context, jobs, qq
from app.enums.chat import RunStatus
from app.models.chat import ReplyRun, Room
from app.skills.companion import PERSONA, PERSONA_VERSION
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
                if room.channel == "simulator":
                    jobs.deliver_simulated(db, run)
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

        trace = None
        try:
            with self.sessions() as db:
                turn = context.read_turn(db, db.get_one(ReplyRun, run_id))
            bundle = builder.build(turn, PERSONA, PERSONA_VERSION, estimate=self.model.estimate)
            trace = bundle.trace
            answer = self.model.complete(bundle.messages)
        except (BudgetExceeded, ModelFailure) as error:
            self.fail(run_id, lease, str(error), getattr(error, "retryable", False), trace)
            return True
        except Exception as error:
            log.error("Reply run %s failed during preparation or generation (%s)", run_id, type(error).__name__)
            self.fail(run_id, lease, "reply_processing_error", False, trace)
            return True

        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if run:
                run.context_trace = trace
                run.model, run.provider_id, run.usage = answer.model, answer.provider_id, answer.usage
                run.first_text_ms, run.elapsed_ms = answer.first_text_ms, answer.elapsed_ms
                jobs.enqueue_delivery(db, run, answer.text)
        return True

    def deliver_qq(self, delivery):
        try:
            receipt = self.qq_client.send(delivery)
        except QQError as error:
            with self.sessions.begin() as db:
                run = jobs.owned(db, delivery.run_id, delivery.lease, RunStatus.SENDING)
                if run:
                    qq.delivery_problem(db, run, error.code, status=error.status, trace=error.trace,
                                        retryable=error.retryable, uncertain=error.uncertain)
            return
        with self.sessions.begin() as db:
            run = jobs.owned(db, delivery.run_id, delivery.lease, RunStatus.SENDING)
            if run:
                qq.accepted(db, run, delivery, receipt)

    def fail(self, run_id, lease, reason, retryable, trace):
        with self.sessions.begin() as db:
            run = jobs.owned(db, run_id, lease)
            if run:
                run.context_trace = trace
                jobs.failure(db, run, reason, retryable)
