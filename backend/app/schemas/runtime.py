from dataclasses import dataclass
from typing import Annotated

from pydantic import BaseModel, ConfigDict, StringConstraints


class TaskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9_-]{1,100}$")]
    required_tool: Annotated[str, StringConstraints(pattern=r"^[a-zA-Z0-9_-]{1,64}$")] | None = None
    instruction: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=12000, pattern=r"^[^\x00]+$")
    ]


@dataclass(frozen=True)
class Limits:
    rounds: int = 4
    tools: int = 4
    tokens: int = 32768
    seconds: float = 120
    output: int = 4096

    def __post_init__(self):
        if min(self.rounds, self.tokens, self.seconds, self.output) <= 0 or self.tools < 0:
            raise ValueError("invalid_runtime_limits")


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: str

    def wire(self):
        return {"id": self.id, "type": "function", "function": {"name": self.name, "arguments": self.arguments}}


@dataclass(frozen=True)
class ToolContext:
    audience: str
    owner_match: bool
    workspace: str
    role: str
    revision: int
    external_grants: frozenset[str] = frozenset()
