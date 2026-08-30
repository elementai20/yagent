"""Two people signed in at once — the wall behind the gate.

`test_auth_gate.py` covers who may reach this port at all. This file covers what
happens once two of them are through it, which until now was: everything shared. The
loudest case is the WebSocket, because it needs no guessing to trigger — you sign in,
open the app, and the other person's tokens stream into your tab as they are generated.

Every fixture elsewhere puts exactly one email on the allowlist, and that is the
configuration in which none of these bugs can be observed: one owner means one
directory, one abort set, and a fan-out with nobody else to mis-deliver to. So the
fixture here has two.

Tokens are minted with PyJWT rather than by driving Google's consent screen — the same
bet the rest of the suite makes: pin the wire format the browser actually presents.
"""

from __future__ import annotations

import json
import time

import jwt
import pytest
import requests
from websocket import create_connection

from conftest import AUTH_JWT_SECRET

A_SUB, A_EMAIL = "google-user-a", "yale@example.com"
B_SUB, B_EMAIL = "google-user-b", "second@example.com"


def _token(sub: str, email: str, ttl_s: int = 900) -> str:
    now = int(time.time())
    return jwt.encode(
        {"sub": sub, "email": email, "iss": "yagent", "aud": "yagent-web", "iat": now, "exp": now + ttl_s},
        AUTH_JWT_SECRET,
        algorithm="HS256",
    )


@pytest.fixture(scope="module")
def tokens():
    return {"a": _token(A_SUB, A_EMAIL), "b": _token(B_SUB, B_EMAIL)}


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _ws(base: str, token: str):
    return create_connection(base.replace("http://", "ws://") + f"/ws?token={token}", timeout=10)


def _drain_until(ws, wanted: str, timeout_s: float = 30.0) -> list[dict]:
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


def _drain_all(ws, seconds: float = 1.5) -> list[dict]:
    """Everything this socket receives in a window. Used to assert *silence*."""
    events: list[dict] = []
    deadline = time.time() + seconds
    ws.settimeout(0.4)
    while time.time() < deadline:
        try:
            events.append(json.loads(ws.recv()))
        except Exception:  # noqa: BLE001
            continue
    return events


def test_one_users_turn_never_reaches_the_other_users_socket(backend_two_users, fake_llm, tokens):
    """The leak this whole line of work started from.

    The fan-out was `for (const ws of clients) ws.send(data)` — no filter, because there
    was nothing on an event to filter by. Two browsers, and B watched A think.
    """
    fake_llm.reset()
    fake_llm.enqueue("A 的回覆")

    ws_a = _ws(backend_two_users, tokens["a"])
    ws_b = _ws(backend_two_users, tokens["b"])
    try:
        ws_a.send(json.dumps({"type": "send", "sessionKey": "mu-1", "text": "只有 A 看得到"}))
        events_a = _drain_until(ws_a, "turn:end")
        events_b = _drain_all(ws_b)
    finally:
        ws_a.close()
        ws_b.close()

    assert [e["type"] for e in events_a][-1] == "turn:end"
    assert all(e["ownerSub"] == A_SUB for e in events_a)
    # The real assertion: not "B saw fewer events" but "B saw nothing at all".
    assert events_b == [], f"B's socket received {[e.get('type') for e in events_b]}"


def test_the_session_list_and_transcript_are_per_user(backend_two_users, fake_llm, tokens):
    fake_llm.reset()
    fake_llm.enqueue("A 的秘密")
    fake_llm.enqueue("B 的秘密")

    # Same session key on purpose: keys are filenames inside an owner's directory now,
    # so they collide across owners by design. Flat, the second turn overwrote the first.
    for who, text in (("a", "A 問"), ("b", "B 問")):
        r = requests.post(
            backend_two_users + "/api/dispatch",
            json={"roleId": "pm", "text": text, "sessionKey": "shared-key"},
            headers=_auth(tokens[who]),
            timeout=10,
        )
        assert r.status_code == 202
        # /api/dispatch is fire-and-forget; wait for the transcript to land.
        for _ in range(60):
            got = requests.get(
                backend_two_users + "/api/sessions/shared-key", headers=_auth(tokens[who]), timeout=10
            ).json()["messages"]
            if got:
                break
            time.sleep(0.25)

    a_msgs = requests.get(
        backend_two_users + "/api/sessions/shared-key", headers=_auth(tokens["a"]), timeout=10
    ).json()["messages"]
    b_msgs = requests.get(
        backend_two_users + "/api/sessions/shared-key", headers=_auth(tokens["b"]), timeout=10
    ).json()["messages"]

    assert "A 問" in json.dumps(a_msgs, ensure_ascii=False)
    assert "B 問" not in json.dumps(a_msgs, ensure_ascii=False)
    assert "B 問" in json.dumps(b_msgs, ensure_ascii=False)
    assert "A 問" not in json.dumps(b_msgs, ensure_ascii=False)

    # And the listing shows each person only their own keys.
    a_keys = requests.get(
        backend_two_users + "/api/sessions", headers=_auth(tokens["a"]), timeout=10
    ).json()["sessions"]
    assert "mu-1" in a_keys, "A's own earlier session should still be listed"
    b_keys = requests.get(
        backend_two_users + "/api/sessions", headers=_auth(tokens["b"]), timeout=10
    ).json()["sessions"]
    assert "mu-1" not in b_keys, f"B can see A's sessions: {b_keys}"


def test_rooms_are_per_user_including_the_default_one(backend_two_users, tokens):
    # `GET /api/rooms` seeds the caller's default room. Both people get their own `main`
    # — under the old flat layout that was literally the same file.
    a_rooms = requests.get(
        backend_two_users + "/api/rooms", headers=_auth(tokens["a"]), timeout=10
    ).json()["rooms"]
    assert [r["id"] for r in a_rooms] == ["main"]

    r = requests.post(
        backend_two_users + "/api/rooms",
        json={"name": "A 的房間"},
        headers=_auth(tokens["a"]),
        timeout=10,
    )
    assert r.status_code == 201
    a_room_id = r.json()["room"]["id"]

    b_rooms = requests.get(
        backend_two_users + "/api/rooms", headers=_auth(tokens["b"]), timeout=10
    ).json()["rooms"]
    assert [r["id"] for r in b_rooms] == ["main"], f"B sees A's rooms: {b_rooms}"

    # B cannot read A's room even knowing its id, and cannot delete it either.
    assert (
        requests.get(
            backend_two_users + f"/api/rooms/{a_room_id}", headers=_auth(tokens["b"]), timeout=10
        ).status_code
        == 404
    )
    assert (
        requests.delete(
            backend_two_users + f"/api/rooms/{a_room_id}", headers=_auth(tokens["b"]), timeout=10
        ).status_code
        == 404
    )
    # …and it is still there for A afterwards.
    assert (
        requests.get(
            backend_two_users + f"/api/rooms/{a_room_id}", headers=_auth(tokens["a"]), timeout=10
        ).status_code
        == 200
    )
