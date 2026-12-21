"""Local interruption policy. The simulator and every live dispatch gate use this function."""
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field

POLICY_VERSION = "routing-1"
Machine = Literal["awake", "locked", "sleeping", "unknown"]
Desktop = Literal["interactive", "chat_open", "offline", "unknown"]
Activity = Literal["recent", "idle", "unknown", "not_authorized"]
Connection = Literal["ready", "offline", "unknown"]


class Conditions(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)
    strategy: Literal["pet", "qq", "smart"]
    enabled: bool = True
    qq_authorized: bool = False
    machine: Machine = "unknown"
    desktop: Desktop = "unknown"
    activity: Activity = "unknown"
    qq: Connection = "unknown"
    owner_active: bool = False
    quiet_hours: bool = False
    busy: bool = False
    dnd: bool = False
    waiting: bool = False
    within_cooldown: bool = False
    quota_used: bool = False
    confirmed_owner: bool = True
    idle_due: bool = True


class Decision(BaseModel):
    channel: Literal["pet", "qq"] | None = None
    reason: str


def decide(s: Conditions) -> Decision:
    for blocked, reason in (
        (not s.enabled, "disabled"), (not s.confirmed_owner, "authorization_changed"),
        (s.dnd, "do_not_disturb"), (s.busy, "owner_busy"), (s.quiet_hours, "quiet_hours"),
        (s.waiting, "waiting_for_reply"), (s.quota_used, "daily_limit"), (s.within_cooldown, "cooldown"),
        (s.owner_active, "owner_active"), (not s.idle_due, "idle_not_due"),
        (s.desktop == "chat_open", "desktop_chat_open"),
        (s.desktop == "unknown", "desktop_unknown"),
    ):
        if blocked:
            return Decision(reason=reason)
    if s.machine == "unknown":
        return Decision(reason="machine_unknown")
    if s.strategy != "qq":
        if s.machine == "awake" and s.desktop == "interactive":
            if s.strategy == "pet" or s.activity == "recent":
                return Decision(channel="pet", reason="pet_interactive")
            if s.activity != "idle":
                return Decision(reason="activity_unknown")
        if s.strategy == "pet":
            return Decision(reason="pet_offline" if s.desktop == "offline" else "mac_" + s.machine)
    if not s.qq_authorized:
        return Decision(reason="qq_not_authorized")
    if s.qq != "ready":
        return Decision(reason="qq_" + s.qq)
    if s.machine in {"locked", "sleeping"}:
        reason = "mac_" + s.machine
    elif s.strategy == "qq":
        reason = "qq_selected"
    else:
        reason = "pet_offline" if s.desktop == "offline" else "computer_idle"
    return Decision(channel="qq", reason=reason)


class Simulation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conditions: Conditions
    minutes_since_speech: int = Field(35, ge=0, le=10080)
    idle_minutes: int = Field(30, ge=5, le=1440)
    count_today: int = Field(0, ge=0, le=100)
    daily_limit: int = Field(2, ge=1, le=10)

    def run(self):
        inputs = self.conditions.model_copy(update={
            "idle_due": self.minutes_since_speech >= self.idle_minutes,
            "owner_active": self.conditions.owner_active or self.minutes_since_speech < 2,
            "quota_used": self.count_today >= self.daily_limit,
        })
        result = decide(inputs)
        return {"policy": POLICY_VERSION, **result.model_dump(), "generation_allowed": bool(result.channel)}

