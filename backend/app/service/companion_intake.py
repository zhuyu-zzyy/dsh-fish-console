from sqlalchemy import select
from app.crud import companionship, runtime
from app.models.companionship import CompanionTask
from app.models.identity import Agent
from app.schemas.companionship import CompanionOptions
from app.stores.reminders import parse
from app.utils.clock import now

LABELS = {"fish": "小鱼日常", "drawing": "绘画", "music": "音乐", "food": "美食"}
KEYWORDS = {
    "drawing": ("画", "水彩", "素描"),
    "music": ("音乐", "琴", "歌", "曲"),
    "food": ("吃", "饭", "餐", "食", "烹饪"),
}


def on_owner_message(db, audit, msg, on_answer=None):
    if not audit.owner_match or not audit.official_direct or msg.role != "user":
        return
    row = companionship.policy(db, lock=True)
    opts = CompanionOptions.model_validate(row.options)
    active = db.scalars(
        select(CompanionTask).where(
            CompanionTask.owner == audit.principal_id,
            CompanionTask.generation == audit.owner_generation,
            CompanionTask.room_id == msg.room_id,
            CompanionTask.state.in_(companionship.ACTIVE),
        )
    ).all()
    text = msg.text.strip().rstrip("。！!")
    cancel = text in ("取消回访", "取消提醒", "取消所有回访", "别再提醒我")
    for t in active:
        if min(msg.sent_at, msg.received_at) < t.created:
            continue
        if t.kind == "idle" and t.state in ("pending", "reasoning"):
            t.state, t.error = "cancelled", "owner_active"
            if t.run_id:
                runtime.emit(
                    db, t.run_id, "companion.state", task_id=t.id, state=t.state, target=t.target
                )
        elif (
            t.state == "pet_pending"
            and t.dispatched
            and min(msg.sent_at, msg.received_at) >= t.dispatched
        ):
            t.receipt = {"owner_reply_received": True}
        elif cancel and t.kind == "appointment" and t.state not in ("dispatching", "pet_pending"):
            t.state = "cancelled"
            if t.run_id:
                runtime.emit(
                    db, t.run_id, "companion.state", task_id=t.id, state=t.state, target=t.target
                )
        elif t.state == "waiting" and t.dispatched and min(msg.sent_at, msg.received_at) >= t.dispatched:
            t.state = "answered"
            if (on_answer and opts.enabled and row.owner == audit.principal_id and row.generation == audit.owner_generation
                    and min(msg.sent_at, msg.received_at) >= row.changed and not cancel):
                on_answer()
                on_answer = None
            if t.run_id:
                runtime.emit(
                    db, t.run_id, "companion.state", task_id=t.id, state=t.state, target=t.target
                )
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
