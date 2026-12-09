"""Read-only circadian projection. The oscillator never schedules work or writes state."""
from bisect import bisect_right
from datetime import UTC, datetime, time, timedelta
from functools import lru_cache
from math import cos, pi
from zoneinfo import ZoneInfo

from app.schemas.emotion_life import PHASES, minute_of_day

BASE_ENERGY = .68
ENERGY = dict(zip(PHASES, (.73, .85, .66, .80, .57, .32), strict=True))
TRANSITION = 20 * 60


@lru_cache(maxsize=512)
def civil_knots(day, schedule):
    zone = ZoneInfo(schedule.timezone)
    knots = []
    for offset in (-1, 0, 1):
        midnight = datetime.combine(day + timedelta(days=offset), time.min)
        for index, phase in enumerate(PHASES):
            naive = midnight + timedelta(minutes=minute_of_day(getattr(schedule, phase)))
            # A repeated hour starts a phase once, on its first occurrence. A missing
            # civil minute takes effect at the first valid instant after the gap.
            local = naive.replace(tzinfo=zone, fold=0)
            stamp = local.astimezone(UTC)
            if stamp.astimezone(zone).replace(tzinfo=None) != naive:
                lo = int(naive.replace(tzinfo=zone, fold=1).timestamp())
                hi = int(stamp.timestamp())
                while lo < hi:
                    mid = (lo + hi) // 2
                    if datetime.fromtimestamp(mid, zone).replace(tzinfo=None) < naive:
                        lo = mid + 1
                    else:
                        hi = mid
                stamp = datetime.fromtimestamp(hi, UTC)
            knots.append((stamp.timestamp(), naive, index))
    # Consecutive starts that coincide in a spring gap resolve to the last civil start.
    ordered = {ts: idx for ts, _, idx in sorted(knots)}
    return tuple(ordered), tuple(ordered.values())


def rhythm(at, schedule):
    if not schedule or not schedule.enabled:
        return "off", BASE_ENERGY
    wall = at.astimezone(ZoneInfo(schedule.timezone))
    stamps, indices = civil_knots(wall.date(), schedule)
    t = at.timestamp()
    i = bisect_right(stamps, t) - 1
    phase = PHASES[indices[i]]
    boundary = i if t - stamps[i] <= stamps[i + 1] - t else i + 1
    before = ENERGY[PHASES[indices[boundary - 1]]]
    after = ENERGY[PHASES[indices[boundary]]]
    width = min(TRANSITION, (stamps[boundary] - stamps[boundary - 1]) / 2,
                (stamps[boundary + 1] - stamps[boundary]) / 2)
    fraction = max(0., min(1., .5 + (t - stamps[boundary]) / (2 * width)))
    return phase, before + (after - before) * (.5 - .5 * cos(pi * fraction))


def effective_energy(anchor, schedule):
    _, base = rhythm(anchor.at, schedule)
    return max(.08, min(.96, base + anchor.energy - BASE_ENERGY)) if schedule and schedule.enabled else anchor.energy


def inclination(phase, snapshot):
    if phase == "off":
        return None
    if phase == "night":
        return "sleep"
    if phase == "midday":
        return "eat_rice"
    if phase == "morning" or snapshot.mood == "subdued":
        return "main"
    if phase == "evening":
        return "swing" if snapshot.energy >= 45 else "main"
    return "swing" if snapshot.energy >= 76 or snapshot.mood == "cheerful" else "main"


def presentation(anchor, snapshot, schedule):
    phase, _ = rhythm(anchor.at, schedule)
    return {"phase": phase, "scene": inclination(phase, snapshot)}
