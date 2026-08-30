"""Host-reaching capabilities belong to the operator, over the real HTTP surface.

The vitest layer pins the resolution rules and the loop's tool filter in-process.
This layer answers the question a browser asks: with two people signed in and the
host tools left **on**, does the second person's session actually get less?

That configuration is the whole point. Before `src/capabilities.ts` the startup guard
refused to boot it, so every two-user test ran against a backend with shell,
PROJECTS_ROOT and the coding harness already turned off — a setup in which there is
nothing left to leak and therefore nothing to catch.
"""

import json
import time

import jwt
import pytest
import requests
from websocket import create_connection

from conftest import AUTH_JWT_SECRET

OP_SUB, OP_EMAIL = "google-op", "yale@example.com"
GUEST_SUB, GUEST_EMAIL = "google-guest", "second@example.com"

HOST_TOOLS = {"shell", "dispatch_coding_task", "list_project_files", "read_project_file"}


def _token(sub: str, email: str) -> str:
    now = int(time.time())
    return jwt.encode(
        {"sub": sub, "email": email, "iss": "yagent", "aud": "yagent-web", "iat": now, "exp": now + 900},
        AUTH_JWT_SECRET,
        algorithm="HS256",
    )


@pytest.fixture(scope="module")
def tokens():
    return {"op": _token(OP_SUB, OP_EMAIL), "guest": _token(GUEST_SUB, GUEST_EMAIL)}


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def test_projects_root_picker_is_operator_only(backend_operator, tokens):
    """`/api/files?root=projects` is the one way to reach PROJECTS_ROOT without a tool."""
    op = requests.get(
        backend_operator + "/api/files?root=projects&q=README", headers=_auth(tokens["op"]), timeout=10
    )
    assert op.status_code == 200
    assert any("README.md" in e["path"] for e in op.json()["entries"]), op.json()

    guest = requests.get(
        backend_operator + "/api/files?root=projects&q=README", headers=_auth(tokens["guest"]), timeout=10
    )
    assert guest.status_code == 403, guest.text


def test_the_default_picker_does_not_leak_projects_to_a_guest(backend_operator, tokens):
    """The frontend never sends `root`, and that path searches BOTH roots.

    Gating only the explicit `root=projects` request would have left the composer's
    `@` picker handing a guest absolute paths into every repo on the machine — while
    looking guarded, because the denied root is never named.
    """
    res = requests.get(
        backend_operator + "/api/files?q=README", headers=_auth(tokens["guest"]), timeout=10
    )
    assert res.status_code == 200
    assert [e for e in res.json()["entries"] if e["root"] == "projects"] == []


def _tools_offered(backend, fake_llm, token, session_key):
    """Dispatch one turn and report every tool name the model was offered.

    Waits for `turn:end` over the socket rather than for the first request to appear.
    `/api/dispatch` returns 202 and the turn keeps running in the background, so a
    helper that returns early leaves a live turn behind — and since `fake_llm` is
    session-scoped and shared, that turn then eats replies enqueued by whichever test
    file runs next. Symptom: a *different*, unrelated test fails on each run.
    """
    fake_llm.reset()
    fake_llm.enqueue({"text": "ok"})
    ws = create_connection(backend.replace("http://", "ws://") + f"/ws?token={token}", timeout=10)
    try:
        res = requests.post(
            backend + "/api/dispatch",
            json={"roleId": "engineer", "text": "go", "sessionKey": session_key},
            headers=_auth(token),
            timeout=10,
        )
        assert res.status_code == 202, res.text
        ws.settimeout(2.0)
        deadline = time.time() + 30
        while time.time() < deadline:
            try:
                if json.loads(ws.recv()).get("type") == "turn:end":
                    break
            except Exception:
                continue
        else:
            raise AssertionError("the turn never ended")
    finally:
        ws.close()

    assert fake_llm.requests, "the turn never reached the model"
    return {t["function"]["name"] for req in fake_llm.requests for t in (req.get("tools") or [])}


def test_a_dispatched_turn_offers_host_tools_to_the_operator_only(backend_operator, fake_llm, tokens):
    """The capability boundary as a browser (or a script) actually experiences it."""
    for_op = _tools_offered(backend_operator, fake_llm, tokens["op"], "caps-op")
    assert HOST_TOOLS & for_op, f"operator lost host tools entirely: {sorted(for_op)}"

    for_guest = _tools_offered(backend_operator, fake_llm, tokens["guest"], "caps-guest")
    assert not (HOST_TOOLS & for_guest), f"guest was offered {sorted(HOST_TOOLS & for_guest)}"
    # Not a demotion to read-only — `advise` mode is the separate axis for that.
    assert "read_file" in for_guest, sorted(for_guest)


def test_role_settings_are_shared_config_and_operator_only(backend_operator, tokens):
    """`roles/roles.json` is a repo file with no owner directory in its path.

    Reading it stays open (you need the roster to talk to anyone). Writing changes the
    operator's turns too — every role's model, harness and tool allowlist, for
    everyone — so it sits with the other things only the operator holds.

    ⚠️ The operator half deliberately posts to a **nonexistent** role id. `saveRole`
    resolves `./roles/roles.json` from cwd, not from `WORKSPACE_DIR`, so a successful
    write here would edit the developer's actual repo file — which is presumably why
    this endpoint had no test at all. An unknown id is rejected by `saveRole` *after*
    the gate and *before* the write, so a 400 proves the operator got through while
    nothing is persisted. Anything that needs a real write wants `ROLES_FILE` to be
    overridable first.
    """
    assert (
        requests.get(backend_operator + "/api/roles", headers=_auth(tokens["guest"]), timeout=10).status_code
        == 200
    )

    denied = requests.post(
        backend_operator + "/api/roles/engineer",
        json={"actionMode": "advise"},
        headers=_auth(tokens["guest"]),
        timeout=10,
    )
    assert denied.status_code == 403, denied.text

    # Same request shape, operator token, unknown id: past the gate, stopped by saveRole.
    got_through = requests.post(
        backend_operator + "/api/roles/no-such-role-xyz",
        json={"actionMode": "advise"},
        headers=_auth(tokens["op"]),
        timeout=10,
    )
    assert got_through.status_code == 400, got_through.text
    assert "no-such-role-xyz" in got_through.json()["error"]

    # And the guest is stopped by the gate, not by the id — same unknown id, still 403.
    assert (
        requests.post(
            backend_operator + "/api/roles/no-such-role-xyz",
            json={"actionMode": "advise"},
            headers=_auth(tokens["guest"]),
            timeout=10,
        ).status_code
        == 403
    )
