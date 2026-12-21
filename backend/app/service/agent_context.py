"""Build the already-authorized turn inside the transaction holding the agent's shared policy lock."""
from dataclasses import replace


from app.crud import cognition, companion_topics as links, companionship, context, identity, memory
from app.models.chat import Message
from app.schemas.sources import Turn
from app.service.preference_memory import recall
from app.service.owner_topics import authorized_turn





def for_run(db, run, audit):
    link = links.pin(db, run.id)
    if link:
        return authorized_turn(db, run, link)
    if run.reason == 'proactive':
        return Turn('direct', context.line(db.get_one(Message, run.trigger_id)), ())
    turn = context.read_turn(db, run, allow_memory=False)
    if turn.kind != "direct":
        return turn
    visible = identity.visible_direct_messages(db, audit, [m.id for m in turn.history])
    if run.reason == "desktop_chat" and turn.current.reply_to:
        original = next((m for m in turn.history if m.external_id == turn.current.reply_to), None)
        if original and companionship.desktop_question(db, identity.agent(db), run.room_id, original.id):
            visible.add(original.id)
    if audit.owner_match:
        visible.difference_update(memory.private_history(db, run.room_id, visible))
    visible.difference_update(cognition.private_ids(db, visible))
    visible.difference_update(links.restricted_ids(db, run.room_id, visible))
    history = tuple(replace(m, quoted_text=None) for m in turn.history if m.id in visible)
    # A QQ-provided excerpt can contain an answer from a previous binding even in the same room.
    # Resolve direct references solely from authorized history, including references outside the recent window.
    current = replace(turn.current, quoted_text=None)
    visible_seqs = {m.seq for m in history} | {current.seq}
    materials = tuple(record for record in turn.materials if record.source_seq in visible_seqs)
    return replace(turn, current=current, history=history, materials=materials + recall(db, audit, turn))
