"""The two ways a turn is started from outside: POST /api/dispatch and the WS `send`
frame — and the event stream the browser renders from.

`sendReply` is a no-op on the web channel: the UI draws the reply from `turn:end`.
So the event stream *is* the contract, not the HTTP response body.
"""

from __future__ import annotations

import json
import time

import requests
from websocket import create_connection


def _drain_until(ws, wanted: str, timeout_s: float = 30.0) -> list[dict]:
    """Collect events until `wanted` arrives (or time runs out)."""
    events: list[dict] = []
    deadline = time.time() + timeout_s
    ws.settimeout(2.0)
    while time.time() < deadline:
        try:
            events.append(json.loads(ws.recv()))
        except Exception:  # noqa: BLE001 - a read timeout is normal while the turn runs
            continue
        if events[-1].get("type") == wanted:
            return events
    raise AssertionError(f"never saw {wanted}; got {[e.get('type') for e in events]}")


def test_ws_send_runs_a_turn_and_streams_the_lifecycle(backend, fake_llm):
    fake_llm.reset()
    fake_llm.enqueue("從 WebSocket 來的回覆")

    ws = create_connection(backend.replace("http://", "ws://") + "/ws", timeout=10)
    try:
        ws.send(json.dumps({"type": "send", "sessionKey": "ws-contract-1", "text": "哈囉"}))
        events = _drain_until(ws, "turn:end")
    finally:
        ws.close()

    types = [e["type"] for e in events]
    assert "turn:start" in types
    assert "llm:response" in types
    assert "context:update" in types
    assert types[-1] == "turn:end"

    end = events[-1]
    assert end["finalText"] == "從 WebSocket 來的回覆"
    assert end["sessionKey"] == "ws-contract-1"

    # And the transcript is readable back over REST.
    saved = requests.get(f"{backend}/api/sessions/ws-contract-1", timeout=10).json()["messages"]
    assert saved[0]["role"] == "user"
    assert saved[-1]["content"] == "從 WebSocket 來的回覆"


def test_ws_ignores_malformed_frames(backend):
    ws = create_connection(backend.replace("http://", "ws://") + "/ws", timeout=10)
    try:
        ws.send("this is not json")
        ws.send(json.dumps({"type": "send"}))  # no sessionKey, no text
        ws.send(json.dumps({"type": "unknown-verb", "sessionKey": "x"}))
        # Still alive and still serving.
        assert requests.get(f"{backend}/api/roles", timeout=10).ok
    finally:
        ws.close()


def test_dispatch_accepts_and_runs_in_the_background(backend, fake_llm):
    fake_llm.reset()
    fake_llm.enqueue("派工完成")

    ws = create_connection(backend.replace("http://", "ws://") + "/ws", timeout=10)
    try:
        res = requests.post(
            f"{backend}/api/dispatch",
            json={"roleId": "pm", "text": "做一件事", "sessionKey": "dispatch-1"},
            timeout=10,
        )
        assert res.status_code == 202
        events = _drain_until(ws, "turn:end")
    finally:
        ws.close()

    assert events[-1]["finalText"] == "派工完成"


def test_dispatch_rejects_a_request_with_no_text(backend):
    res = requests.post(f"{backend}/api/dispatch", json={"roleId": "pm"}, timeout=10)
    assert res.status_code == 400
