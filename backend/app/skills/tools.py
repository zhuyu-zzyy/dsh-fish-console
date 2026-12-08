"""The server-owned registry of bounded, side-effect-free companion tools."""

from dataclasses import dataclass
from typing import Callable, Literal

from pydantic import BaseModel, Field
from app.schemas.delegation import StrictFields

from app.schemas.runtime import ToolContext


class AddInput(StrictFields):
    left: int = Field(ge=-1_000_000_000, le=1_000_000_000)
    right: int = Field(ge=-1_000_000_000, le=1_000_000_000)


class Sum(StrictFields):
    total: int


class Empty(StrictFields):
    pass


class Status(StrictFields):
    workspace: str
    role: str
    revision: int


def add(values, context):
    return {"total": values.left + values.right}


def companion_status(values, context):
    return {"workspace": context.workspace, "role": context.role, "revision": context.revision}


@dataclass(frozen=True)
class Tool:
    name: str
    version: str
    description: str
    inputs: type[BaseModel]
    outputs: type[BaseModel]
    handler: Callable | None
    permission: Literal["public", "verified_owner"]
    timeout: float = 3
    enabled: bool = True
    risk: str = "read_only"
    idempotency: str = "pure"

    def allowed(self, scope: ToolContext):
        if self.idempotency == "lookup_only" and self.name not in scope.external_grants:
            return False
        return self.enabled and (
            self.permission == "public"
            or (self.permission == "verified_owner" and scope.audience == "owner_direct" and scope.owner_match)
        )

    def wire(self):
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": self.inputs.model_json_schema(),
            },
        }


class ToolRegistry:
    def __init__(self, definitions=None, *, external=()):
        if definitions is None:
            definitions = (
                Tool("add_numbers", "1", "计算两个整数之和。", AddInput, Sum, add, "public"),
                Tool(
                    "companion_status",
                    "1",
                    "读取本次已验证主人私聊的工作区及角色版本。",
                    Empty,
                    Status,
                    companion_status,
                    "verified_owner",
                ),
            )
        self.entries = {}
        for tool in (*definitions,*external):
            if tool.name in self.entries or tool.timeout <= 0:
                raise ValueError("invalid_tool_definition")
            self.entries[tool.name] = tool

    def advertised(self, scope):
        return [t.wire() for t in self.entries.values() if t.allowed(scope)]

    def describe(self):
        return [
            {
                "name": t.name,
                "version": t.version,
                "description": t.description,
                "input_schema": t.inputs.model_json_schema(),
                "output_schema": t.outputs.model_json_schema(),
                "enabled": t.enabled,
                "permission": t.permission,
                "risk": t.risk,
                "timeout_seconds": t.timeout,
                "idempotency": t.idempotency,
            }
            for t in self.entries.values()
        ]
