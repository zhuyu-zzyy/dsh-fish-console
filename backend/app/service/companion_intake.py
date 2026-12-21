from sqlalchemy import select
from app.crud import companionship, companion_routing
from app.crud.qq import referenced
from app.models.companionship import CompanionTask
from app.models.identity import Agent
from app.schemas.companionship import CompanionOptions
from app.stores.reminders import parse
from app.service.owner_topics import selection
from app.utils.clock import now

LABELS = {"fish": "小鱼日常", "drawing": "绘画", "music": "音乐", "food": "美食"}
KEYWORDS = {
    "drawing": ("画", "水彩", "素描"),
    "music": ("音乐", "琴", "歌", "曲"),
    "food": ("吃", "饭", "餐", "食", "烹饪"),
}


def on_owner_message(db, audit, msg, on_answer=None, *, quote_update=False):
    if not audit.owner_match or not audit.official_direct or msg.role != "user":
        return
    row = companionship.policy(db, lock=True)
    text = msg.text.strip().rstrip("。！!")
    cancel = text in ("取消回访", "取消提醒", "取消所有回访", "别再提醒我")
    if quote_update:
        if not cancel:
            match_quoted_reply(db, audit, msg, row, on_answer)
        return
    opts = CompanionOptions.model_validate(row.options)
    register_busy(db, row, audit.principal_id, audit.owner_generation, msg)
    active = db.scalars(
        select(CompanionTask).where(
            CompanionTask.owner == audit.principal_id,
            CompanionTask.generation == audit.owner_generation,
            CompanionTask.room_id == msg.room_id,
            CompanionTask.state.in_(companionship.ACTIVE),
        )
    ).all()
    for t in active:
        if min(msg.sent_at, msg.received_at) < t.created:
            continue
        if t.kind == "idle" and t.state in ("pending", "reasoning"):
            companionship.set_state(db, t, "cancelled", "owner_active")
        elif cancel and t.kind == "appointment" and t.state not in ("dispatching", "pet_pending"):
            companionship.set_state(db, t, "cancelled")
    if not cancel:
        match_quoted_reply(db, audit, msg, row, on_answer)
    if (
        not opts.enabled
        or row.owner != audit.principal_id
        or row.generation != audit.owner_generation
        or cancel
        or msg.quoted_text
        or msg.quoted_ref
        or msg.reply_to
        or min(msg.sent_at, msg.received_at) < row.changed
    ):
        return
    reminder = parse(text, msg.sent_at, opts.timezone)
    if not reminder:
        return
    due, question = reminder
    topic = next((k for k, words in KEYWORDS.items() if any(w in question for w in words)), "fish")
    if topic not in opts.topics or due <= now():
        return
    companionship.queue(
        db,
        row,
        db.get_one(Agent, "fish"),
        msg.room_id,
        kind="appointment",
        target=opts.target,
        source="official:" + str(msg.id),
        topic=topic,
        due=due,
        note=question,
    )


def register_busy(db, policy, owner, generation, msg):
    if not db.info.get("routing_ready", True) or not owner:
        return
    if selection(msg.text)[2].strip().rstrip("。！!") not in {"还在忙", "晚点再聊"}:
        return
    agent = db.get_one(Agent, "fish")
    if (owner, generation) == (agent.owner_id, agent.owner_generation):
        options = CompanionOptions.model_validate(policy.options)
        companion_routing.mark_busy(db, owner, generation, min(msg.sent_at, msg.received_at), options.busy_minutes)


def on_desktop_message(db, agent, policy, msg, question):
    register_busy(db, policy, agent.owner_id, agent.owner_generation, msg)
    if agent.owner_id:
        pending = select(CompanionTask).filter_by(owner=agent.owner_id, generation=agent.owner_generation, kind="idle")
        for task in db.scalars(pending.where(CompanionTask.state.in_(("pending", "reasoning")))):
            companionship.set_state(db, task, "cancelled", "owner_active")
    if not question:
        return
    task, original = question
    if task.state == "pet_pending":
        # The native host accepts a reply target only after this device displayed that exact caption.
        task.receipt = {"result": "captioned"}
        companionship.begin_wait(db, task, CompanionOptions.model_validate(policy.options), original.id)
    if task.state != "waiting" or companionship.expire_if_due(db, task, msg.received_at):
        return
    companionship.set_state(db, task, "answered", reply_message_id=msg.id, reply_channel="pet")


def match_quoted_reply(db, audit, msg, row, on_answer=None):
    if selection(msg.text)[0] or not (audit.owner_match and audit.official_direct and msg.role == "user" and msg.quoted_ref and msg.reply_to):
        return
    # receive_qq resolves the platform quotation to the canonical message in this room.
    # Only an accepted outbound QQ message can be answered on QQ during this phase.
    original = referenced(db, msg.room_id, msg.quoted_ref)
    if not original or original.role != "assistant" or original.external_id != msg.reply_to:
        return
    jobs = db.scalars(select(CompanionTask).where(
        CompanionTask.state == "waiting", CompanionTask.target == "qq",
        CompanionTask.owner == audit.principal_id, CompanionTask.generation == audit.owner_generation,
        CompanionTask.room_id == msg.room_id, CompanionTask.receipt["result"].as_string() == "accepted",
        CompanionTask.receipt["outbound_id"].as_string() == msg.reply_to,
    ).order_by(CompanionTask.id).limit(2).with_for_update()).all()
    if len(jobs) != 1:
        return
    task = jobs[0]
    if not task.dispatched or msg.received_at < task.dispatched or msg.sent_at < task.dispatched.replace(microsecond=0):
        return
    if companionship.expire_if_due(db, task, now()):
        return
    reason = companionship.allowed(db, task, row)
    if reason not in (None, "quiet_hours"):
        return
    companionship.set_state(db, task, "answered", reply_message_id=msg.id, reply_channel="qq")
    if (on_answer and row.options.get("enabled") and row.owner == audit.principal_id
            and row.generation == audit.owner_generation and min(msg.sent_at, msg.received_at) >= row.changed):
        on_answer()
