from dataclasses import dataclass

from app.enums.chat import RoomKind
from app.schemas.sources import HistoryLine, Material, Turn


@dataclass(frozen=True)
class Case:
    name: str
    turn: Turn
    expected: frozenset[str]
    excluded: frozenset[str]
    speakers: dict[str, str]


def examples() -> tuple[Case, ...]:
    private = HistoryLine(11, 1, 1, "dm", "user", "lin", "林禾", "我的私聊称呼是小禾", None)
    first = HistoryLine(21, 2, 1, "a", "user", "lin", "林禾", "我带了青枣", None)
    second = HistoryLine(22, 2, 2, "b", "user", "lan", "阿岚", "我带了雪梨", None)
    ask = HistoryLine(23, 2, 3, "c", "user", "lan", "阿岚", "她带了什么？", "a")
    secret = Material("memory", "alias", 1, "lin", 1, True, "小禾", 1)
    wrong_scope = Material("memory", "group-private", 2, "lin", 1, True, "私下的称呼", 1)
    withdrawn = Material("memory", "alias", 1, "lin", 2, False, "", 1)
    other_tool = Material("tools", "other-turn", 2, None, 1, True, "另一轮工具结果", 1, trigger_id=22)
    return (
        Case("双人群聊和私聊隔离", Turn(RoomKind.GROUP, ask, (first, second, private, first), (secret, wrong_scope, other_tool)),
             frozenset({"message:21", "message:22", "message:23"}), frozenset({"message:11", "memory:alias", "memory:group-private", "tools:other-turn"}),
             {"a": "lin", "b": "lan", "c": "lan"}),
        Case("已授权私聊资料", Turn(RoomKind.DIRECT, private, (), (secret,)), frozenset({"memory:alias", "message:11"}),
             frozenset(), {"dm": "lin"}),
        Case("删除版本优先", Turn(RoomKind.DIRECT, private, (), (withdrawn, secret)), frozenset({"message:11"}),
             frozenset({"memory:alias"}), {"dm": "lin"}),
    )
