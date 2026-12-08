import json
from time import monotonic

from websockets.exceptions import ConnectionClosed, InvalidHandshake, InvalidStatus
from websockets.sync.client import connect

GROUP_AND_C2C = 1 << 25


class GatewayError(Exception):
    def __init__(self, code, reset=False, slow=False):
        super().__init__(code)
        self.reset, self.slow = reset, slow


def listen(client, checkpoint, on_dispatch, on_heartbeat, stop, dial=connect):
    session, seq, _ = checkpoint
    try:
        with dial(client.gateway(), open_timeout=12, close_timeout=2, ping_interval=None, max_size=2**22) as socket:
            hello = json.loads(socket.recv(timeout=12))
            if hello.get("op") != 10:
                raise GatewayError("qq_missing_hello")
            interval = float(hello["d"]["heartbeat_interval"]) / 1000
            if not 1 <= interval <= 180:
                raise GatewayError("qq_invalid_heartbeat")

            def send(op, data):
                socket.send(json.dumps({"op": op, "d": data}))

            token = "QQBot " + client.token()
            if session and seq is not None:
                send(6, {"token": token, "session_id": session, "seq": seq})
            else:
                send(2, {"token": token, "intents": GROUP_AND_C2C, "shard": [0, 1]})
            next_beat, awaiting = monotonic() + interval, False
            ready = False
            login_deadline = monotonic() + 25
            while not stop.is_set():
                clock = monotonic()
                if not ready and clock > login_deadline:
                    raise GatewayError("qq_ready_timeout")
                if clock >= next_beat:
                    if awaiting:
                        raise GatewayError("qq_heartbeat_timeout")
                    send(1, seq)
                    awaiting, next_beat = True, clock + interval
                try:
                    raw = socket.recv(timeout=min(1, max(.05, next_beat - monotonic())))
                except TimeoutError:
                    continue
                frame = json.loads(raw)
                op = frame.get("op")
                if op == 0:
                    on_dispatch(frame)
                    if frame.get("s") is not None:
                        seq = frame["s"]
                    if frame.get("t") in ("READY", "RESUMED"):
                        ready = True
                elif op == 11:
                    awaiting = False
                    if ready:
                        on_heartbeat()
                elif op == 1:
                    send(1, seq)
                elif op == 7:
                    raise GatewayError("qq_server_reconnect")
                elif op == 9:
                    raise GatewayError("qq_invalid_session", reset=True)
    except ConnectionClosed as error:
        code = error.rcvd.code if error.rcvd else 1006
        raise GatewayError(f"qq_ws_{code}", reset=code in (4006, 4007),
                           slow=code in (4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915)) from error
    except InvalidStatus as error:
        code = error.response.status_code
        raise GatewayError(f"qq_ws_http_{code}", slow=code in (401, 403, 429)) from error
    except InvalidHandshake as error:
        raise GatewayError("qq_invalid_handshake") from error
