"""Civil-time rhythm settings and bounded, synthetic long-run inputs."""
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import AwareDatetime, Field, StrictBool, field_validator, model_validator

from app.schemas.emotion import EventKind, Personality, Strength, Value

PHASES = ("morning", "day", "midday", "afternoon", "evening", "night")
Clock = Annotated[str, Field(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d$")]
Revision = Annotated[int, Field(strict=True, ge=0)]
Minute = Annotated[int, Field(strict=True, ge=0, le=43200)]


def minute_of_day(value):
    hour, minute = map(int, value.split(":"))
    return hour * 60 + minute


class LifeSchedule(Value):
    enabled: StrictBool = False
    timezone: str = Field(default="Asia/Shanghai", max_length=72)
    morning: Clock = "06:30"
    day: Clock = "09:00"
    midday: Clock = "12:00"
    afternoon: Clock = "14:00"
    evening: Clock = "18:30"
    night: Clock = "22:30"

    @field_validator("timezone")
    @classmethod
    def known_zone(cls, value):
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError) as exc:
            raise ValueError("请选择有效的 IANA 时区") from exc
        return value

    @model_validator(mode="after")
    def circular_order(self):
        minutes = [minute_of_day(getattr(self, name)) for name in PHASES]
        gaps = [(b - a) % 1440 for a, b in zip(minutes, minutes[1:] + minutes[:1])]
        if min(gaps) < 40 or sum(gaps) != 1440:
            raise ValueError("六个时段须按作息顺序排列，相邻至少 40 分钟，可跨午夜")
        return self


class ScheduleEdit(Value):
    role_id: str
    revision: Revision
    schedule: LifeSchedule


class SourceOptions(Value):
    memory_confirmation: StrictBool = False
    companion_answer: StrictBool = False


class SourceEdit(Value):
    stamp: str
    revision: Revision
    options: SourceOptions


class LabEvent(Value):
    minute: Minute
    kind: EventKind
    intensity: Strength = .75
    count: Annotated[int, Field(strict=True, ge=1, le=120)] = 1
    interval_minutes: Annotated[int, Field(strict=True, ge=0, le=1440)] = 1


class LifeExperiment(Value):
    start: AwareDatetime
    days: Literal[1, 7, 30] = 1
    seed: Annotated[int, Field(strict=True, ge=0, le=2147483647)] = 42
    scenario: Literal["idle", "routine", "activity", "praise", "failure"] = "routine"
    schedule: LifeSchedule = LifeSchedule(enabled=True)
    traits: Personality = Personality()
    events: Annotated[tuple[LabEvent, ...], Field(max_length=16)] = ()
    restart_minute: Minute | None = None
    until_minute: Minute | None = None

    @field_validator("start", mode="before")
    @classmethod
    def explicit_date(cls, value):
        if not isinstance(value, (str, datetime)):
            raise ValueError("请指定带时区的起始日期")
        return value

    @model_validator(mode="after")
    def limits(self):
        try:
            utc = self.start.astimezone(UTC)
            for day in (utc - timedelta(days=2), utc + timedelta(days=self.days + 2)):
                day.astimezone(ZoneInfo(self.schedule.timezone))
        except (ValueError, OverflowError) as exc:
            raise ValueError('模拟区间超出可表示的日历日期') from exc
        end = self.days * 1440
        if self.until_minute is not None and self.until_minute > end:
            raise ValueError("推进时间超过所选天数")
        if self.restart_minute is not None and self.restart_minute > end:
            raise ValueError("重启时间超过所选天数")
        if sum(e.count for e in self.events) > 360 or any(
            e.minute + (e.count - 1) * e.interval_minutes > end for e in self.events
        ):
            raise ValueError("事件序列超过模拟范围或 360 次上限")
        return self
