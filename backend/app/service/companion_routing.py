from datetime import timedelta
from app.crud import companionship as tasks, companion_routing as records, identity
from app.domain.companion_routing import Conditions, Decision, decide
from app.schemas.companionship import CompanionOptions
from app.stores.companion_presence import local_sample
from app.utils.clock import now


class CompanionRouting:
    def __init__(self, window, app_id, sample=local_sample):
        self.window, self.app_id, self.sample = window, app_id, sample
        self.started = now()

    def evaluate(self, db, job, policy, instant, *, pinned):
        opt = CompanionOptions.model_validate(policy.options)
        strategy = job.target if job.kind == "trial" else opt.target
        permitted = tasks.allowed(db, job, policy, instant)
        waiting, count, cooldown = tasks.rate_status(db, job, opt, instant)
        until = records.quiet_until(db, job.owner, job.generation)
        latest = tasks.latest_activity(db, identity.agent(db), job.room_id)
        # A booked trial still respects an ongoing conversation on either channel.
        active = bool(latest and latest.activity_at > instant - timedelta(minutes=2))
        active = active or records.owner_reasoning(db, job, instant)
        inputs = Conditions(strategy=strategy, qq_authorized=(strategy == "qq" or opt.smart_qq),
            enabled=job.kind == "trial" or opt.enabled, owner_active=active, dnd=opt.do_not_disturb,
            busy=bool(until and until > instant), waiting=waiting,
            within_cooldown=cooldown, quota_used=count >= opt.per_day,
            quiet_hours=permitted == "quiet_hours", confirmed_owner=permitted in (None, "quiet_hours"))
        if permitted or inputs.busy or inputs.dnd or active or waiting or inputs.quota_used or cooldown:
            denied = decide(inputs)
            return (Decision(reason=permitted) if permitted else denied), inputs
        machine, activity, desktop = self.sample(self.window, opt)
        inputs = inputs.model_copy(update={"machine":machine, "activity":activity, "desktop":desktop,
                                           "qq":records.qq_state(db, self.app_id, now(), self.started)})
        decision = decide(inputs)
        if pinned and decision.channel and decision.channel != job.target:
            decision = Decision(reason="channel_changed")
        return decision, inputs

    def gate(self, db, job):
        result, _ = self.evaluate(db, job, tasks.policy(db), now(), pinned=True)
        return None if result.channel else result.reason

