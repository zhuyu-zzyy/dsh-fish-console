from dataclasses import dataclass

from app.enums.chat import RoomKind


@dataclass(frozen=True)
class Policy:
    direct_input: int = 4096
    group_input: int = 8192
    window: int = 1_000_000
    output_reserve: int = 4096
    safety_margin: int = 256

    def input_cap(self, kind: RoomKind) -> int:
        limit = self.direct_input if kind == RoomKind.DIRECT else self.group_input
        return min(limit, self.window - self.output_reserve - self.safety_margin)
