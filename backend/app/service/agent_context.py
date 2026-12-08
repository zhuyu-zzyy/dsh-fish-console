"""Build the already-authorized turn inside the transaction holding the agent's shared policy lock."""
from dataclasses import replace


from app.crud import context, identity, memory
from app.service.preference_memory import recall





def for_run(db, run, audit):
    turn = context.read_turn(db, run, allow_memory=False)
    if run.reason == "proactive":
        return replace(turn,history=(),materials=())
    if turn.kind != "direct":
        return turn
    visible = identity.visible_direct_messages(db, audit, [m.id for m in turn.history])
    if audit.owner_match:
        visible.difference_update(memory.private_history(db, run.room_id, visible))
    history = tuple(replace(m, quoted_text=None) for m in turn.history if m.id in visible)
    # A QQ-provided excerpt can contain an answer from a previous binding even in the same room.
    # Resolve direct references solely from authorized history, including references outside the recent window.
    current = replace(turn.current, quoted_text=None)
    visible_seqs = {m.seq for m in history} | {current.seq}
    materials = tuple(record for record in turn.materials if record.source_seq in visible_seqs)
    return replace(turn, current=current, history=history, materials=materials + recall(db, audit, turn))
