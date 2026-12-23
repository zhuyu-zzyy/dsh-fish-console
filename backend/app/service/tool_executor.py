"""Validate both sides of each tool invocation. Workers are killed at a timeout or cancellation."""

import json
import os
from multiprocessing import get_context
from time import monotonic

from pydantic import ValidationError


def failure(code):
    return {"ok": False, "error": {"type": code}}


def invoke(tool, arguments, scope, sender):
    if os.name == "nt":
        sender.send_bytes(b"ready")
    try:
        output = tool.handler(arguments, scope)
        verified = tool.outputs.model_validate(output).model_dump(mode="json")
        if len(json.dumps(verified).encode()) > 8192:
            result = failure("output_too_large")
        else:
            result = {"ok": True, "data": verified}
    except ValidationError:
        result = failure("invalid_output")
    except Exception:
        result = failure("execution_error")
    try:
        sender.send_bytes(json.dumps(result, allow_nan=False).encode())
    finally:
        sender.close()


class ToolExecutor:
    def __init__(self, delegations=None):
        self.delegations = delegations

    def execute(self, tool, raw, scope, control, *, call_id=None):
        control.check()
        if tool is None:
            return failure("unknown_tool")
        if not tool.enabled:
            return failure("tool_disabled")
        if not tool.allowed(scope):
            return failure("permission_denied")
        if tool.risk != "read_only" or tool.idempotency not in {"pure","lookup_only"}:
            return failure("unsupported_effect")
        try:
            arguments = tool.inputs.model_validate_json(raw, strict=True)
        except (ValueError, TypeError):
            return failure("invalid_arguments")
        if tool.idempotency == "lookup_only":
            if not self.delegations:
                return failure("external_tools_disabled")
            return self.delegations.execute(tool,scope,control,call_id)
        process_context = get_context("spawn")
        receiver, sender = process_context.Pipe(duplex=False)
        child = process_context.Process(target=invoke, args=(tool, arguments, scope, sender), daemon=True)
        starting = os.name == "nt"
        deadline = monotonic() + (12 if starting else tool.timeout)
        try:
            child.start()
            sender.close()
            while True:
                control.check()
                remaining = deadline - monotonic()
                if remaining <= 0:
                    return failure("tool_timeout")
                if receiver.poll(min(0.05, remaining)):
                    packet = receiver.recv_bytes(16384)
                    if starting:
                        if packet != b"ready":
                            return failure("execution_error")
                        starting = False
                        deadline = monotonic() + tool.timeout
                        continue
                    return json.loads(packet)
                if not child.is_alive() and not receiver.poll():
                    return failure("execution_error")
        except (OSError, EOFError, ValueError):
            return failure("execution_error")
        finally:
            sender.close()
            receiver.close()
            if child.pid is not None:
                if child.is_alive():
                    child.terminate()
                child.join(0.25)
                if child.is_alive():
                    child.kill()
                    child.join()
                child.close()
