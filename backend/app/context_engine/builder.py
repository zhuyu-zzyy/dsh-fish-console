import json
from collections.abc import Callable

from app.schemas.sources import Turn
from . import budget
from .policies import Policy
from .processors import compressor, deduplicator, isolation, resolver, selector
from .providers import emotion, history, knowledge, memory, task_state, tools
from .schemas import ContextBundle, Item
from .tokenizer import upper_estimate


def render(item: Item, *, quoted_in_history: bool = True) -> dict[str, str]:
    line = item.line
    if line and line.role == "assistant":
        return {"role": "assistant", "content": item.text}
    if line:
        data = {"message_id": line.external_id, "speaker_id": line.sender_id, "speaker": line.display_name,
                "reply_to": line.reply_to, "text": item.text}
        if line.quoted_text and (not line.reply_to or not quoted_in_history):
            data["quoted_excerpt"] = line.quoted_text
    else:
        data = {"source": item.kind, "evidence": item.text}
    return {"role": "user", "content": json.dumps(data, ensure_ascii=False, separators=(",", ":"))}


def build(turn: Turn, persona: str, persona_version: str, policy: Policy = Policy(),
          estimate: Callable | None = None, *, emotion_snapshot=None, profile=None, shared_mood=None) -> ContextBundle:
    cap = policy.input_cap(turn.kind)
    current = history.item(turn.current)
    system = {"role": "system", "content": persona}
    records = [r for r in resolver.current_versions(turn.materials) if isolation.visible(r, turn)]
    options = history.collect(turn)
    options.extend(Item(f"topic:{key}", "主人选定的话题记录", body, key) for key, body in turn.topic_evidence)
    for provider in (memory, task_state, knowledge, tools):
        options.extend(provider.collect(records))
    ranked = selector.rank(deduplicator.distinct(options), current.text)
    selected, shortened = [], []
    quoted_in_history = any(i.quoted for i in options)
    current_message = render(current, quoted_in_history=quoted_in_history)
    required = [system, current_message]
    required_cost, method = budget.measure(required, cap, estimate)
    if required_cost > cap:
        raise budget.BudgetExceeded("current_message_exceeds_budget")
    remaining = cap - required_cost
    allowances = profile.limits(cap) if profile else {}
    used = dict.fromkeys(allowances, 0)
    optional = []
    if emotion_snapshot is not None or shared_mood is not None:
        item, hint_cost = emotion.message(emotion_snapshot, shared_mood=shared_mood)
        if hint_cost <= min(remaining, allowances.get('emotion', remaining)):
            with_hint, hint_method = budget.measure([system, item, current_message], cap, estimate)
            if with_hint <= cap:
                optional.append(item)
                required_cost, method = with_hint, hint_method
                remaining = cap - required_cost
    for candidate in ranked:
        cost = upper_estimate([render(candidate)]) - 16
        chosen = candidate
        source = 'history' if candidate.line or candidate.key.startswith('topic:') else candidate.kind
        room_left = min(remaining, allowances[source] - used[source]) if source in allowances else remaining
        if cost > room_left:
            chosen = compressor.shorten(candidate)
            cost = upper_estimate([render(chosen)]) - 16
        if cost <= room_left:
            if source in used:
                used[source] += cost
            selected.append(chosen)
            remaining -= cost
            if chosen.text != candidate.text:
                shortened.append(chosen.key)

    def assemble():
        ordered = sorted(selected, key=lambda i: (i.line is not None, i.seq))
        return [system, *optional, *(render(i) for i in ordered), current_message]

    messages = assemble()
    count, method = budget.measure(messages, cap, estimate) if selected else (required_cost, method)
    while selected and count > cap:
        selected.pop()
        messages = assemble()
        count, method = (upper_estimate(messages), "local_bytes") if selected else (required_cost, method)
    keys = [i.key for i in selected] + [current.key]
    return ContextBundle(messages, {
        "room_id": turn.current.room_id, "cutoff_seq": current.seq, "persona_version": persona_version,
        "included": keys, "compressed": [k for k in shortened if k in keys],
        "omitted": [i.key for i in ranked if i.key not in keys], "estimated_tokens": count,
        **({"emotion_tokens_upper": hint_cost} if optional else {}),
        **({"purpose": profile.purpose, "source_caps": allowances} if profile else {}),
        "token_method": method, "input_cap": cap,
    })
