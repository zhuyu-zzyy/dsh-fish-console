"""Authenticated local client for the reviewed DSH job plugin. No universal dispatch or session API."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import stat
from typing import Literal
from uuid import UUID

import httpx
from pydantic import Field, ValidationError, model_validator

from app.schemas.delegation import ExternalCapability, ExternalToolError as AdapterError, StrictFields

NAME = "dsh_runtime_check"


class ProbeResult(StrictFields):
    check: Literal["passed"]
    code: str = Field(pattern=r"^[0-9A-F]{8}$")


class RemoteJob(StrictFields):
    request_id: str
    external_id: str | None = Field(pattern=r"^fishcheck-[0-9a-f]{16}$")
    state: Literal["submitting", "running", "stopping", "completed", "failed", "killed", "unknown"]
    result: ProbeResult | None

    @model_validator(mode="after")
    def consistent(self):
        if (self.state == "completed") != (self.result is not None):
            raise ValueError("inconsistent terminal state")
        if self.state in {"running", "stopping", "completed", "killed"} and self.external_id is None:
            raise ValueError("missing native identifier")
        return self


class DshAdapter:
    definition = ExternalCapability(
        NAME, "1", "通过外部 DSH 作业系统执行只读自检，返回真实校验码。", ProbeResult
    )

    def __init__(self, directory):
        self.directory = Path(directory)

    @contextmanager
    def connection(self):
        if os.name == "nt":
            raise AdapterError("executor_unavailable")
        try:
            info = self.directory.lstat()
            path = self.directory / "executor.sock"
            sock = path.lstat()
            if (
                not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
                or not stat.S_ISSOCK(sock.st_mode)
                or sock.st_uid != os.getuid()
                or sock.st_mode & 0o077
            ):
                raise AdapterError("untrusted_endpoint")
            with os.fdopen(os.open(self.directory / "pair.key", os.O_RDONLY | os.O_NOFOLLOW)) as file:
                meta = os.fstat(file.fileno())
                if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
                    raise AdapterError("pairing_denied")
                key = file.read(80).strip()
            if not re.fullmatch("[0-9a-f]{64}", key):
                raise AdapterError("pairing_denied")
        except OSError as exc:
            raise AdapterError("executor_unavailable") from exc
        with httpx.Client(
            base_url="http://localhost",
            transport=httpx.HTTPTransport(uds=str(path), retries=0),
            timeout=httpx.Timeout(1.2),
            follow_redirects=False,
            trust_env=False,
            headers={"Authorization": "Bearer " + key},
        ) as client:
            yield client

    def request(self, method, route, body=None):
        try:
            with self.connection() as client, client.stream(method, route, json=body) as response:
                if response.status_code in (401, 403):
                    raise AdapterError("pairing_denied")
                if response.status_code == 404:
                    raise AdapterError("task_not_found")
                if response.status_code != 200:
                    raise AdapterError("executor_response_error")
                payload = bytearray()
                for chunk in response.iter_bytes(chunk_size=2048):
                    payload.extend(chunk)
                    if len(payload) > 4096:
                        raise AdapterError("invalid_executor_reply")
                return json.loads(payload)
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            raise AdapterError("executor_unavailable") from exc
        except httpx.HTTPError as exc:
            raise AdapterError("connection_lost") from exc
        except (ValueError, TypeError) as exc:
            raise AdapterError("invalid_executor_reply") from exc

    def discover(self):
        result = self.request("GET", "/v1/capabilities")
        if result != {"protocol": 1, "tools": [NAME], "operations": ["submit", "lookup", "cancel"]}:
            raise AdapterError("unsupported_capability")
        return result

    def job(self, action, request_id):
        key = str(UUID(request_id))
        if key != request_id or UUID(key).version != 4:
            raise ValueError("invalid delegation id")
        route = "/v1/checks/" + key
        if action == "submit":
            result = self.request("POST", "/v1/checks", {"request_id": key})
        elif action == "lookup":
            result = self.request("GET", route)
        elif action == "cancel":
            result = self.request("POST", route + "/cancel")
        else:
            raise ValueError("unknown adapter operation")
        try:
            job = RemoteJob.model_validate(result)
            if job.request_id != key:
                raise ValueError("mismatched delegation")
            return job
        except (ValidationError, ValueError) as exc:
            raise AdapterError("invalid_executor_reply") from exc
