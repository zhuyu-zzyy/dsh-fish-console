"""Wire input caps are independent of the output reservation. Optional ceilings are never fillers."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Profile:
    purpose: str
    input: int
    output: int
    history: int
    memory: int
    task_state: int
    emotion: int

    def limits(self, available):
        cap = min(self.input, available)
        return {"history": cap * self.history // 100, "memory": min(1024, cap * self.memory // 100),
                "task_state": cap * self.task_state // 100, "emotion": min(self.emotion, cap // 5)}

    def describe(self, available):
        cap = min(self.input, available)
        return {"purpose": self.purpose, "input_cap": cap, "output_reserve": self.output,
                "safety_margin": 256, "source_caps": self.limits(cap)}


PROFILES = {p.purpose: p for p in (
    Profile("greeting", 2048, 512, 18, 22, 12, 220),
    Profile("chat", 4096, 4096, 62, 20, 16, 280),
    Profile("group", 8192, 4096, 70, 0, 15, 280),
    Profile("topic", 4096, 4096, 62, 18, 16, 280),
    Profile("task", 8192, 4096, 42, 12, 25, 280),
)}


def for_request(reason, kind, linked=False):
    if reason == "proactive":
        return PROFILES["greeting"]
    if linked:
        return PROFILES["topic"]
    if reason == "local_task":
        return PROFILES["task"]
    return PROFILES["group" if kind == "group" else "chat"]
