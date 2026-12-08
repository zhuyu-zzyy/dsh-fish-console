from threading import Lock
from time import monotonic
from urllib.parse import quote, urlsplit

import httpx

from app.enums.chat import RoomKind
from app.schemas.qq import Delivery, PlatformReceipt


API = "https://api.bot.qq.com"
ALLOWED_WS_HOSTS = {"api.bot.qq.com", "api.sgroup.qq.com", "sandbox.api.sgroup.qq.com"}


class QQError(Exception):
    def __init__(self, code: str, *, status=None, trace=None, retryable=False, uncertain=False):
        super().__init__(code)
        self.code = code
        self.status = status
        self.trace = trace
        self.retryable = retryable
        self.uncertain = uncertain


def _result(response: httpx.Response, sending=False):
    trace = response.headers.get("x-tps-trace-id") or response.headers.get("trace-id")
    try:
        body = response.json()
    except ValueError:
        body = None
    if not isinstance(body, dict):
        raise QQError("qq_invalid_response", status=response.status_code, trace=trace, uncertain=sending)
    code = body.get("err_code") or body.get("code") or 0
    if not response.is_success or str(code) != "0":
        status = response.status_code
        raise QQError(f"qq_{code}" if str(code) != "0" else f"qq_http_{status}", status=status, trace=trace,
                      retryable=status == 429 or (not sending and status >= 500),
                      uncertain=sending and (status >= 500 or str(code) == "40054005"))
    data = body.get("data", body)
    if not isinstance(data, dict):
        raise QQError("qq_invalid_data", status=response.status_code, trace=trace, uncertain=sending)
    return data, trace


class QQClient:
    def __init__(self, app_id: str, secret: str, transport=None):
        self.app_id = app_id
        self._secret = secret
        self._client = httpx.Client(base_url=API, timeout=httpx.Timeout(12, connect=7),
                                    follow_redirects=False, transport=transport)
        self._token = ""
        self._expires = 0.0
        self._lock = Lock()

    def close(self):
        self._client.close()

    def token(self):
        with self._lock:
            if self._token and monotonic() < self._expires:
                return self._token
            try:
                response = self._client.post("/app/getAppAccessToken", json={"appId": self.app_id, "clientSecret": self._secret})
            except httpx.HTTPError as error:
                raise QQError("qq_token_network", retryable=True) from error
            data, _ = _result(response)
            token = data.get("access_token")
            if not isinstance(token, str) or not token:
                raise QQError("qq_token_missing")
            self._token = token
            self._expires = monotonic() + max(1, int(data.get("expires_in", 7200)) - 60)
            return token

    def _request(self, path, payload=None):
        sending = payload is not None
        for attempt in range(2):
            token = self.token()
            headers = {"Authorization": "QQBot " + token, "X-Union-Appid": self.app_id}
            try:
                if sending:
                    response = self._client.post(path, headers=headers, json=payload)
                else:
                    response = self._client.get(path, headers=headers)
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as error:
                raise QQError("qq_connect_failed", retryable=True) from error
            except httpx.HTTPError as error:
                raise QQError("qq_transport_interrupted", uncertain=sending, retryable=not sending) from error
            if response.status_code == 401 and not attempt:
                with self._lock:
                    if self._token == token:
                        self._expires = 0
                continue
            data, trace = _result(response, sending)
            return data, trace, response.status_code

    def gateway(self):
        data, _, _ = self._request("/gateway/bot")
        url = data.get("url", "")
        parsed = urlsplit(url)
        if parsed.scheme != "wss" or parsed.hostname not in ALLOWED_WS_HOSTS or parsed.username or parsed.password:
            raise QQError("qq_invalid_gateway")
        return url

    def send(self, delivery: Delivery) -> PlatformReceipt:
        if delivery.app_id != self.app_id:
            raise QQError("qq_account_mismatch")
        target_type = "users" if delivery.kind == RoomKind.DIRECT else "groups"
        payload = {"content": delivery.text, "msg_type": 0, "msg_id": delivery.trigger, "msg_seq": 1}
        if delivery.reference:
            payload["message_reference"] = {"message_id": delivery.reference}
        data, trace, status = self._request(f"/v2/{target_type}/{quote(delivery.target, safe='')}/messages", payload)
        return self._receipt(data,trace,status)

    def send_proactive(self,target,text):
        # Official proactive C2C text. A passive message ID or event ID would have different semantics.
        data,trace,status=self._request(f"/v2/users/{quote(target,safe='')}/messages",{"content":text,"msg_type":0})
        return self._receipt(data,trace,status)

    @staticmethod
    def _receipt(data,trace,status):
        message_id = data.get("id")
        if status == 202 or not isinstance(message_id, str) or not message_id:
            raise QQError("qq_send_unconfirmed", status=status, trace=trace, uncertain=True)
        ext = data.get("ext_info")
        ref = ext.get("ref_idx") if isinstance(ext, dict) else None
        return PlatformReceipt(message_id, ref if isinstance(ref, str) and ref else None, trace, status)
