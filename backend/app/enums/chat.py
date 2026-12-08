from enum import StrEnum


class RoomKind(StrEnum):
    DIRECT = "direct"
    GROUP = "group"


class RunStatus(StrEnum):
    QUEUED = "queued"
    GENERATING = "generating"
    PENDING_DELIVERY = "pending_delivery"
    SENDING = "sending"
    QQ_ACCEPTED = "qq_accepted"
    DELIVERY_UNKNOWN = "delivery_unknown"
    SIMULATED_DELIVERED = "simulated_delivered"
    SKIPPED = "skipped"
    FAILED = "failed"


ACTIVE = (RunStatus.QUEUED, RunStatus.GENERATING, RunStatus.PENDING_DELIVERY, RunStatus.SENDING)
