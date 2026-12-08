def upper_estimate(messages: list[dict[str, str]]) -> int:
    """Conservative local byte count including a per-message serialization allowance."""
    return 16 + sum(16 + len(m["content"].encode("utf-8")) + len(m["role"]) for m in messages)
