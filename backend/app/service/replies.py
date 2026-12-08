from app.crud import identity, jobs, qq
from app.enums.chat import RunStatus
from app.models.chat import Room
from app.service.agent_runtime import AgentRuntime
from app.stores.qq import QQError


class ReplyService:
    def __init__(self, sessions, model, qq_client=None, *, limits=None, registry=None, delegations=None):
        self.sessions = sessions
        self.model = model
        self.qq_client = qq_client
        self.runtime = AgentRuntime(sessions, model, qq_client, limits=limits, registry=registry,delegations=delegations)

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
                if room.channel in {"simulator", "companion"}:
                    jobs.deliver_local(db, run, version.document["self_name"])
                    return True
                if room.channel != "qq" or not self.qq_client or room.bot_id != self.qq_client.app_id:
                    qq.delivery_problem(db, run, "qq_account_unavailable")
                    return True
                delivery = qq.claim_delivery(db, run, room)
            elif run.attempts >= jobs.MAX_ATTEMPTS:
                self.runtime.fail_locked(db, run, "worker_lease_exhausted", False)
                return True
            else:
                run_id, lease = run.id, jobs.claim(db, run)

        if delivery:
            self.deliver_qq(delivery)
            return True

        self.runtime.execute(run_id, lease)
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
                qq.delivery_problem(
                    db,
                    run,
                    error.code,
                    status=error.status,
                    trace=error.trace,
                    retryable=error.retryable,
                    uncertain=error.uncertain,
                )
                return
            qq.accepted(db, run, delivery, receipt, version.document["self_name"])
