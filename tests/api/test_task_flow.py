"""The assistant's task flow, walked end to end over the real HTTP surface.

This is the acceptance test for the whole subsystem: a request comes in, an agent
drafts a spec, a *human* approves it, the agent executes and records a deliverable, the
human edits and accepts it, and finally leaves feedback. Every gate here is a real
POST, which is the property that matters — the agent has no tool that can pass one.
"""

from __future__ import annotations

import json
import time

import pytest
import requests


def _wait_for_status(base: str, task_id: str, status: str, timeout_s: float = 20.0) -> dict:
    """Turns run in the background (the endpoints return before they finish)."""
    deadline = time.time() + timeout_s
    last = None
    while time.time() < deadline:
        last = requests.get(f"{base}/api/tasks/{task_id}", timeout=10).json()["task"]
        if last["status"] == status:
            return last
        time.sleep(0.2)
    raise AssertionError(f"task stayed in {last and last['status']!r}, expected {status!r}")


def test_full_flow(backend, fake_llm):
    fake_llm.reset()
    # The drafting turn: read the request, then submit a spec for approval.
    fake_llm.enqueue(
        {"tool": "submit_task_spec", "args": {"taskId": "PLACEHOLDER", "spec": "1. 查資料 2. 寫成報告\n假設：只看繁中來源"}},
        "已送審。",
    )

    created = requests.post(
        f"{backend}/api/tasks",
        json={"content": "幫我查一下台灣的 AI 補助方案", "tag": "research", "draft": False},
        timeout=10,
    )
    assert created.status_code == 201
    task = created.json()["task"]
    task_id = task["id"]
    # Recording is not starting: a request lands in the backlog and waits for someone
    # to decide how it gets done. And a backlog item is not a gate — the badge counts
    # decisions that unblock work in flight, not everything ever written down.
    assert task["status"] == "backlog"
    assert task["gate"] is None
    # The request is stored verbatim — the layer nothing is allowed to overwrite.
    assert task["content"] == "幫我查一下台灣的 AI 補助方案"

    # --- ○怎麼做 → 任務 → ○審核 --------------------------------------------------
    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "submit_task_spec", "args": {"taskId": task_id, "spec": "1. 查資料 2. 寫成報告"}},
        "已送審，等你核准。",
    )
    # Routing to an agent is what starts the drafting turn — nothing dispatches here.
    routed = requests.post(f"{backend}/api/tasks/{task_id}/route", json={"roleId": "yale-agent"}, timeout=10)
    assert routed.status_code == 200
    assert routed.json()["task"]["roleId"] == "yale-agent"
    pending = _wait_for_status(backend, task_id, "pending_approval")
    assert pending["gate"] == "approval"

    # A human sends it back first; the reason is mandatory and reaches the agent.
    assert requests.post(f"{backend}/api/tasks/{task_id}/reject", json={}, timeout=10).status_code == 409
    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "submit_task_spec", "args": {"taskId": task_id, "spec": "只查 2026 年的方案"}},
        "改好了。",
    )
    sent_back = requests.post(
        f"{backend}/api/tasks/{task_id}/reject", json={"reason": "範圍太大，只要今年的"}, timeout=10
    )
    assert sent_back.status_code == 200
    assert sent_back.json()["task"]["status"] == "draft"
    assert sent_back.json()["task"]["rejectReason"] == "範圍太大，只要今年的"

    # A rejection must RESTART the drafting on its own. Nothing dispatches a turn here
    # — if the server does not, the task sits in `draft` with a reason nobody reads and
    # 退回 becomes a button that records an opinion and stops the flow dead. (Found on
    # the first real-model run, where exactly that happened.)
    _wait_for_status(backend, task_id, "pending_approval")
    assert requests.get(f"{backend}/api/tasks/{task_id}", timeout=10).json()["task"]["spec"] == "只查 2026 年的方案"

    # --- ○審核 → 執行 → 成果 -----------------------------------------------------
    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "add_task_result", "args": {"taskId": task_id, "title": "補助方案彙整", "kind": "report", "body": "初稿內容"}},
        {"tool": "submit_for_review", "args": {"taskId": task_id}},
        "做完了。",
    )
    approved = requests.post(f"{backend}/api/tasks/{task_id}/approve", timeout=10)
    assert approved.status_code == 200
    assert approved.json()["task"]["status"] == "running"

    reviewing = _wait_for_status(backend, task_id, "pending_review")
    assert reviewing["gate"] == "review"
    results = requests.get(f"{backend}/api/tasks/{task_id}", timeout=10).json()["results"]
    assert [r["title"] for r in results] == ["補助方案彙整"]
    assert results[0]["body"] == "初稿內容"

    # --- ○編輯 → 存檔 ------------------------------------------------------------
    accepted = requests.post(
        f"{backend}/api/tasks/{task_id}/accept",
        json={"results": [{"id": results[0]["id"], "body": "我改過的內容"}]},
        timeout=10,
    )
    assert accepted.status_code == 200
    assert accepted.json()["task"]["status"] == "archived"
    # The archived deliverable is the one the human approved, not the one produced.
    edited = requests.get(f"{backend}/api/tasks/{task_id}", timeout=10).json()["results"][0]
    assert edited["body"] == "我改過的內容"
    assert edited["editedByHuman"] is True

    # Archived is terminal, but the feedback gate is still open.
    assert accepted.json()["task"]["gate"] == "feedback"

    # --- ○回饋 -------------------------------------------------------------------
    done = requests.post(
        f"{backend}/api/tasks/{task_id}/feedback", json={"feedback": "下次先問預算上限"}, timeout=10
    )
    assert done.status_code == 200
    assert done.json()["task"]["gate"] is None


def test_agent_cannot_pass_a_gate(backend, fake_llm):
    """The design's central claim, asserted rather than asserted-in-a-comment."""
    tools = requests.get(f"{backend}/api/tools", timeout=10).json()
    names = {t["name"] for t in (tools["tools"] if isinstance(tools, dict) else tools)}
    assert "create_task" in names, "task tools should be registered"
    for forbidden in ("approve_task", "accept_task", "reject_task", "archive_task"):
        assert forbidden not in names


def test_a_stale_card_gets_409_not_500(backend, fake_llm):
    """A double-tapped approve button on a phone must not start a billable turn twice."""
    fake_llm.reset()
    created = requests.post(
        f"{backend}/api/tasks", json={"content": "重複點擊測試", "draft": False}, timeout=10
    ).json()["task"]
    # It is still a draft — there is nothing to approve yet.
    stale = requests.post(f"{backend}/api/tasks/{created['id']}/approve", timeout=10)
    assert stale.status_code == 409
    assert "cannot approve" in stale.json()["error"]


def test_tasks_require_a_real_id(backend):
    assert requests.get(f"{backend}/api/tasks/nope-not-real", timeout=10).status_code == 404
    assert requests.post(f"{backend}/api/tasks/nope/approve", timeout=10).status_code == 404


# --- The gate ON, which is the configuration the whole flow was NOT tested in ------

def test_a_signed_in_users_task_is_visible_to_the_turn_working_on_it(backend_auth, fake_llm):
    """The bug this exists for, found by using the app rather than by testing it.

    A task opened over REST is stored under the signed-in user's `sub`. The turn that
    drafts its spec is started by the server, and if that turn does not carry the same
    owner it defaults to the solo one — so `get_task` reads a different directory and
    the agent reports the user's own task as missing. Every earlier test passed because
    they all ran with auth OFF, where both sides are the solo owner and agree by
    accident. This asserts the two identities are actually the same one.
    """
    from test_auth_gate import _auth, _token  # same minting helper, same wire format

    hdr = _auth(_token())
    fake_llm.reset()
    created = requests.post(
        f"{backend_auth}/api/tasks",
        json={"content": "簽入之後開的任務", "draft": False},
        headers=hdr,
        timeout=10,
    )
    assert created.status_code == 201
    task_id = created.json()["task"]["id"]

    # Drive one drafting turn and let it read the task back through the tool.
    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "get_task", "args": {"taskId": task_id}},
        {"tool": "submit_task_spec", "args": {"taskId": task_id, "spec": "看得到就寫得出來"}},
        "送審了。",
    )
    requests.post(f"{backend_auth}/api/tasks/{task_id}/route", json={"roleId": "yale-agent"}, headers=hdr, timeout=10)

    deadline = time.time() + 20
    while time.time() < deadline:
        task = requests.get(f"{backend_auth}/api/tasks/{task_id}", headers=hdr, timeout=10).json()["task"]
        if task["status"] == "pending_approval":
            break
        time.sleep(0.2)
    else:
        pytest.fail(f"task never reached the approval gate (status={task['status']}) — the turn could not see it")

    assert task["spec"] == "看得到就寫得出來"


def test_tasks_are_scoped_to_the_signed_in_user(backend_auth, fake_llm):
    """Two different `sub`s must not see each other's tasks."""
    from test_auth_gate import _auth
    import jwt
    from conftest import AUTH_JWT_SECRET

    def token_for(sub: str) -> str:
        now = int(time.time())
        return jwt.encode(
            {"sub": sub, "email": "yale@example.com", "iss": "yagent", "aud": "yagent-web", "iat": now, "exp": now + 900},
            AUTH_JWT_SECRET,
            algorithm="HS256",
        )

    a, b = _auth(token_for("google-a")), _auth(token_for("google-b"))
    made = requests.post(
        f"{backend_auth}/api/tasks", json={"content": "A 的任務", "draft": False}, headers=a, timeout=10
    ).json()["task"]

    assert any(t["id"] == made["id"] for t in requests.get(f"{backend_auth}/api/tasks", headers=a, timeout=10).json()["tasks"])
    assert not any(t["id"] == made["id"] for t in requests.get(f"{backend_auth}/api/tasks", headers=b, timeout=10).json()["tasks"])
    # Knowing the id is not enough — the storage path itself is scoped.
    assert requests.get(f"{backend_auth}/api/tasks/{made['id']}", headers=b, timeout=10).status_code == 404


def test_hand_done_work_goes_through_the_same_review_gate(backend, fake_llm):
    """A phone call is still a task: it has a result and it earns feedback.

    Routing it around the review gate would throw away both, which is the only reason
    to keep hand-done work in the system at all.
    """
    fake_llm.reset()
    task_id = requests.post(
        f"{backend}/api/tasks", json={"content": "跟客戶談報價範圍"}, timeout=10
    ).json()["task"]["id"]

    manual = requests.post(f"{backend}/api/tasks/{task_id}/route", json={}, timeout=10)
    assert manual.json()["task"]["status"] == "manual"
    # Work in progress, not a pending decision — it must not sit in the badge.
    assert manual.json()["task"]["gate"] is None

    # Nothing recorded yet, so there is nothing to review.
    assert requests.post(f"{backend}/api/tasks/{task_id}/complete", timeout=10).status_code == 409

    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "add_task_result", "args": {"taskId": task_id, "title": "通話紀錄", "kind": "note", "body": "談定三個模組"}},
        "記好了。",
    )
    requests.post(
        f"{backend}/api/dispatch",
        json={"roleId": "yale-agent", "text": "幫我記一下通話結果", "sessionKey": f"task:{task_id}"},
        timeout=10,
    )
    deadline = time.time() + 20
    while time.time() < deadline:
        if requests.get(f"{backend}/api/tasks/{task_id}", timeout=10).json()["results"]:
            break
        time.sleep(0.2)

    done = requests.post(f"{backend}/api/tasks/{task_id}/complete", timeout=10)
    assert done.json()["task"]["status"] == "pending_review"
    assert done.json()["task"]["gate"] == "review"


def test_backlog_items_do_not_inflate_the_badge(backend, fake_llm):
    """A badge that is always large is one you stop reading."""
    fake_llm.reset()
    for i in range(3):
        requests.post(f"{backend}/api/tasks", json={"content": f"之後再說 {i}"}, timeout=10)
    waiting = requests.get(f"{backend}/api/tasks?awaitingHuman=true", timeout=10).json()["tasks"]
    assert all(t["status"] != "backlog" for t in waiting)


def test_monitor_flags_a_task_the_process_is_not_actually_running(backend, fake_llm):
    """The property that makes the monitor worth opening.

    `running` on disk only means someone pressed approve; it stays true after the
    process doing the work is gone. Reporting such a task as "executing" is how a
    dashboard ends up lying in the direction of everything being fine.
    """
    rows = requests.get(f"{backend}/api/tasks-monitor", timeout=10).json()
    assert "live" in rows and "tasks" in rows
    for t in rows["tasks"]:
        # Nothing is mid-turn in a quiet backend, so nothing may claim to be live.
        assert t["livePhase"] is None
        assert t["stale"] is (t["status"] in ("running", "draft"))


def test_the_phase_log_records_what_a_transcript_cannot(backend, fake_llm):
    """階段紀錄 — the flow's own history.

    Built after debugging a task that went wrong across seven turns and left behind
    only its final state: the transitions existed as events on a socket, which is to
    say they existed until the browser tab closed. The refusals matter most — in that
    failure, three identical 「cannot submit_spec」 lines were the whole explanation and
    they were buried in the middle of a 57-message transcript.
    """
    fake_llm.reset()
    task_id = requests.post(
        f"{backend}/api/tasks", json={"content": "記錄階段用的任務"}, timeout=10
    ).json()["task"]["id"]

    # A refused action: nothing to approve while it is still in the backlog.
    assert requests.post(f"{backend}/api/tasks/{task_id}/approve", timeout=10).status_code == 409

    fake_llm.enqueue(
        {"tool": "submit_task_spec", "args": {"taskId": task_id, "spec": "一二三"}},
        "送審了。",
    )
    requests.post(f"{backend}/api/tasks/{task_id}/route", json={"roleId": "yale-agent"}, timeout=10)
    _wait_for_status(backend, task_id, "pending_approval")

    log = requests.get(f"{backend}/api/tasks/{task_id}", timeout=10).json()["task"]["log"]
    kinds = [e["kind"] for e in log]
    assert "refused" in kinds, "a refused action has to be visible — it is the usual smoking gun"
    assert kinds.count("transition") >= 2  # route + submit_spec
    assert "turn:start" in kinds and "turn:end" in kinds

    refused = next(e for e in log if e["kind"] == "refused")
    assert refused["action"] == "approve"
    assert refused["actor"] == "human"
    assert "cannot approve" in refused["detail"]

    # The turn's accounting is what answers "why did this stage go wrong" without
    # opening the transcript.
    ended = next(e for e in log if e["kind"] == "turn:end")
    assert ended["iterations"] >= 1
    assert "toolErrors" in ended and "costUSD" in ended

    # Transitions carry who and where.
    routed = next(e for e in log if e.get("action") == "route_to_agent")
    assert routed["from"] == "backlog" and routed["to"] == "draft" and routed["actor"] == "human"


def test_asking_is_recorded_as_a_gate_not_a_failure(backend, fake_llm):
    fake_llm.reset()
    task_id = requests.post(f"{backend}/api/tasks", json={"content": "會被反問的需求"}, timeout=10).json()["task"]["id"]

    fake_llm.enqueue(
        {"tool": "ask_user", "args": {"taskId": task_id, "question": "族群是誰？這會改變整份 spec。"}},
        "等你回答。",
    )
    requests.post(f"{backend}/api/tasks/{task_id}/route", json={"roleId": "yale-agent"}, timeout=10)
    asked = _wait_for_status(backend, task_id, "awaiting_input")
    assert asked["gate"] == "input"
    assert "族群" in asked["question"]
    # It asked from drafting, so an answer must resume drafting — not execution.
    assert asked["questionFrom"] == "draft"

    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "submit_task_spec", "args": {"taskId": task_id, "spec": "針對 BNI 的版本"}},
        "改好送審了。",
    )
    answered = requests.post(
        f"{backend}/api/tasks/{task_id}/answer", json={"answer": "BNI 商會成員"}, timeout=10
    )
    assert answered.status_code == 200
    _wait_for_status(backend, task_id, "pending_approval")

    # The answer reached the model rather than being recorded and dropped.
    sent = " ".join(json.dumps(r, ensure_ascii=False) for r in fake_llm.requests)
    assert "BNI 商會成員" in sent


def test_a_turn_that_produced_work_is_not_reported_as_producing_nothing(backend, fake_llm):
    """Measured, and the message was simply false.

    An execution turn recorded three deliverables, then ended with four questions in
    plain text instead of calling submit_for_review. The task was marked failed with
    「執行的回合結束了，但沒有交出任何東西」 — while three finished reports sat on the
    task underneath it. Failing there discards a whole execution's output over a
    missing state transition.
    """
    fake_llm.reset()
    task_id = requests.post(f"{backend}/api/tasks", json={"content": "會產出但忘記送審"}, timeout=10).json()["task"]["id"]

    fake_llm.enqueue({"tool": "submit_task_spec", "args": {"taskId": task_id, "spec": "做三份東西"}}, "送審了。")
    requests.post(f"{backend}/api/tasks/{task_id}/route", json={"roleId": "yale-agent"}, timeout=10)
    _wait_for_status(backend, task_id, "pending_approval")

    # Records a deliverable, then stops to ask — in prose, which is the whole problem.
    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "add_task_result", "args": {"taskId": task_id, "title": "大綱", "kind": "report", "body": "內容"}},
        "Phase 1 完成。停下等你確認：定價這樣可以嗎？",
    )
    requests.post(f"{backend}/api/tasks/{task_id}/approve", timeout=10)

    reviewing = _wait_for_status(backend, task_id, "pending_review")
    assert reviewing["gate"] == "review"

    body = requests.get(f"{backend}/api/tasks/{task_id}", timeout=10).json()
    assert len(body["results"]) == 1

    # And the question it asked in prose has to survive somewhere a person will see it.
    notes = [e for e in body["task"]["log"] if e["kind"] == "note"]
    assert any("定價" in (e.get("detail") or "") for e in notes), "the turn's last words must not be dropped"
    assert any("已代為送審" in (e.get("detail") or "") for e in notes)
