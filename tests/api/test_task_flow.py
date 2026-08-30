"""The assistant's task flow, walked end to end over the real HTTP surface.

This is the acceptance test for the whole subsystem: a request comes in, an agent
drafts a spec, a *human* approves it, the agent executes and records a deliverable, the
human edits and accepts it, and finally leaves feedback. Every gate here is a real
POST, which is the property that matters — the agent has no tool that can pass one.
"""

from __future__ import annotations

import time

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
    assert task["status"] == "draft"
    assert task["gate"] is None
    # The request is stored verbatim — the layer nothing is allowed to overwrite.
    assert task["content"] == "幫我查一下台灣的 AI 補助方案"

    # --- 任務 → ○審核 -----------------------------------------------------------
    fake_llm.reset()
    fake_llm.enqueue(
        {"tool": "submit_task_spec", "args": {"taskId": task_id, "spec": "1. 查資料 2. 寫成報告"}},
        "已送審，等你核准。",
    )
    requests.post(
        f"{backend}/api/dispatch",
        json={"roleId": "yale-agent", "text": f"幫任務 {task_id} 擬架構送審", "sessionKey": f"task:{task_id}"},
        timeout=10,
    )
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
