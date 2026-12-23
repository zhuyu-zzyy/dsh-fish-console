"""Deterministic synthetic timeline. Pure projections, no sessions, model, worker or outbox."""
from collections import deque
from datetime import UTC, datetime, timedelta
import random
from math import ceil
from uuid import NAMESPACE_URL, uuid5
from zoneinfo import ZoneInfo

from app.enums.desktop import RENDER_SCENES
from app.emotion_engine import adaptation, engine, life
from app.schemas.emotion import Anchor, EmotionEvent, EventKind


def inputs(spec):
    rng = random.Random(spec.seed)
    events = []
    for day in range(spec.days):
        if spec.scenario == "routine":
            for slot in (60, 300, 540):
                events.append((day * 1440 + slot + rng.randrange(30), rng.choice(
                    ("praise", "discovery", "task_succeeded", "quiet_break", "tool_failed")), round(rng.uniform(.4, .8), 3)))
        elif spec.scenario != "idle":
            kind = {"activity": "task_succeeded", "praise": "praise", "failure": "tool_failed"}[spec.scenario]
            for count in range(24):
                events.append((day * 1440 + 60 + count * 2, kind, .85))
    for series in spec.events:
        for i in range(series.count):
            events.append((series.minute + i * series.interval_minutes, series.kind.value, series.intensity))
    return sorted(events, key=lambda row: row[0])


def scene_changes(hints, end):
    """Virtual idle window with the native player's 4 s debounce, 30 s dwell and 180 ms fade."""
    current = "main"
    changed = None
    rows = []
    for i, hint in enumerate(hints):
        target = hint["scene"]
        if target not in RENDER_SCENES or target == current:
            continue
        since = hint["minute"] * 60
        commit = max(since + 4, changed + 30 if changed is not None else 0) + .18
        next_hint = hints[i + 1]["minute"] * 60 if i + 1 < len(hints) else None
        if commit > end * 60 or next_hint is not None and commit >= next_hint:
            continue
        rows.append({"minute": round(commit / 60, 3), "second": round(commit, 2),
                     "from": current, "scene": target, "phase": hint["phase"]})
        current, changed = target, commit
    return rows


def run(spec, *, pet=False):
    start = spec.start.astimezone(UTC)
    end = spec.until_minute if spec.until_minute is not None else spec.days * 1440
    at = lambda minute: start + timedelta(minutes=minute)
    traits = spec.traits
    anchor = engine.baseline(traits, start)
    recent = deque(maxlen=adaptation.LIMIT)
    timeline = {}
    for index, (minute, kind, strength) in enumerate(inputs(spec)):
        if minute <= end:
            timeline.setdefault(minute, []).append(EmotionEvent(
                event_id=uuid5(NAMESPACE_URL, f"fish/long-lab/{spec.seed}/{index}"),
                occurred_at=at(minute), kind=kind, intensity=strength))
    stride = 15 if spec.days == 1 else 30 if spec.days == 7 else 60
    samples_at = set(range(0, end + 1, stride)) | {end}
    # Observe the actual stimulus and its short decay even on a month-wide chart.
    samples_at.update(m+d for m in timeline for d in (0, 3, 12) if m+d <= end)
    if spec.schedule.enabled:
        zone = ZoneInfo(spec.schedule.timezone)
        date, last_date = start.astimezone(zone).date(), at(end).astimezone(zone).date()
        while date <= last_date:
            stamps, _ = life.civil_knots(date, spec.schedule)
            samples_at.update(ceil((ts-start.timestamp())/60) for ts in stamps if start.timestamp() <= ts <= at(end).timestamp())
            date += timedelta(days=1)
    moments = sorted(samples_at | set(timeline) | ({spec.restart_minute} if
                     spec.restart_minute is not None and spec.restart_minute <= end else set()))
    samples, changes, effects = [], [], []
    previous_scene = None
    recovered = None
    for minute in moments:
        wall = at(minute)
        for event in timeline.get(minute, ()):
            before = engine.project(anchor, traits, wall)
            gain, workload = adaptation.gains(event, recent)
            anchor = engine.apply(anchor, traits, event, wall, recent=recent)
            recent.append((event.kind, wall))
            effects.append({"minute": minute, "kind": event.kind.value, "gain": round(gain, 5),
                            "workload_gain": round(workload, 5), "energy_delta": round(anchor.energy-before.energy, 5),
                            "mood_delta": round(anchor.mood.valence-before.mood.valence, 6)})
        if minute == spec.restart_minute:
            projected = engine.project(anchor, traits, wall)
            encoded = [(k.value, d.isoformat()) for k, d in recent]
            anchor = Anchor.model_validate_json(anchor.model_dump_json())
            recent = deque(((EventKind(k), datetime.fromisoformat(d)) for k, d in encoded), maxlen=adaptation.LIMIT)
            recovered = {"minute": minute, "same_state": projected == engine.project(anchor, traits, wall),
                         "retained_events": len(recent)}
        current = engine.project(anchor, traits, wall)
        view = engine.describe(current, traits, spec.schedule)
        pose = life.presentation(current, view, spec.schedule)
        if previous_scene != pose["scene"]:
            changes.append({"minute": minute, **pose})
            previous_scene = pose["scene"]
        if minute in samples_at:
            samples.append({"minute": minute, "at": wall, "mood": view.mood, "valence": round(current.mood.valence, 5),
                            "immediate": view.immediate, "intensity": round(view.intensity, 4), "energy": view.energy, **pose})
    if pet:
        return current, traits, spec.schedule, recent
    return {"samples": samples, "events": effects, "inclinations": changes,
            "scenes": scene_changes(changes, end), "restart": recovered,
            "end": samples[-1], "sample_minutes": stride, "seed": spec.seed}
