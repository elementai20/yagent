"""The REST surface `yagent-web/lib/types.ts` is written against.

These assert on *shape*, not on values: a field disappearing or a status code moving
breaks the browser, and nothing in the TypeScript build would catch it.
"""

from __future__ import annotations

import requests


def test_roles_listing(backend):
    body = requests.get(f"{backend}/api/roles", timeout=10).json()
    assert isinstance(body["roles"], list) and body["roles"]
    role = body["roles"][0]
    for field in ("id", "name"):
        assert field in role


def test_tools_listing(backend):
    body = requests.get(f"{backend}/api/tools", timeout=10).json()
    assert isinstance(body["tools"], list) and body["tools"]
    assert {"name", "description"} <= set(body["tools"][0])
    names = {t["name"] for t in body["tools"]}
    # Registered unconditionally in src/index.ts — if these vanish, so does the agent.
    assert {"read_file", "write_file", "save_memory", "load_skill"} <= names


def test_shell_and_browse_stay_unregistered_when_disabled(backend):
    names = {t["name"] for t in requests.get(f"{backend}/api/tools", timeout=10).json()["tools"]}
    assert "shell" not in names
    assert "browse" not in names


def test_coding_agents_and_threads_sources(backend):
    agents = requests.get(f"{backend}/api/agents", timeout=10).json()["agents"]
    assert isinstance(agents, list) and agents
    sources = requests.get(f"{backend}/api/threads-sources", timeout=10).json()["sources"]
    assert isinstance(sources, list)


def test_usage_dashboard_shape(backend):
    body = requests.get(f"{backend}/api/usage", timeout=10).json()
    assert {"summary", "recent", "keys", "budgets"} <= set(body)
    assert isinstance(body["recent"], list)
    assert isinstance(body["budgets"], list)


def test_default_room_is_seeded(backend):
    rooms = requests.get(f"{backend}/api/rooms", timeout=10).json()["rooms"]
    assert any(r["id"] == "main" for r in rooms)


def test_room_lifecycle(backend):
    created = requests.post(f"{backend}/api/rooms", json={"name": "測試會議室"}, timeout=10)
    assert created.status_code == 201
    room_id = created.json()["room"]["id"]
    # Ids double as filenames and as a sessionKey segment.
    assert room_id and all(c.isalnum() or c == "-" for c in room_id)

    listed = requests.get(f"{backend}/api/rooms", timeout=10).json()["rooms"]
    assert any(r["id"] == room_id for r in listed)

    added = requests.post(
        f"{backend}/api/rooms/{room_id}/participants", json={"add": "pm"}, timeout=10
    )
    assert added.ok
    assert "pm" in added.json()["room"]["participants"]

    assert requests.delete(f"{backend}/api/rooms/{room_id}", timeout=10).ok
    listed = requests.get(f"{backend}/api/rooms", timeout=10).json()["rooms"]
    assert not any(r["id"] == room_id for r in listed)


def test_unknown_room_is_404_not_a_silent_fallback(backend):
    assert requests.get(f"{backend}/api/rooms/definitely-not-a-room", timeout=10).status_code == 404


def test_session_endpoints_tolerate_an_unknown_key(backend):
    body = requests.get(f"{backend}/api/sessions/never-seen", timeout=10).json()
    assert body["messages"] == []
    ctx = requests.get(f"{backend}/api/sessions/never-seen/context", timeout=10).json()
    assert ctx["context"] is None


def test_unknown_api_route_is_404(backend):
    assert requests.get(f"{backend}/api/nope", timeout=10).status_code == 404
