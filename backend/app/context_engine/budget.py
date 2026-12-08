from collections.abc import Callable

from .tokenizer import upper_estimate


class BudgetExceeded(ValueError):
    pass


def measure(messages: list[dict], cap: int, exact: Callable | None) -> tuple[int, str]:
    estimated = upper_estimate(messages)
    if exact and estimated >= cap * 0.8:
        count = exact(messages)
        if count is not None:
            return count, "gateway_estimate"
    return estimated, "local_bytes"
