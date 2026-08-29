"""Boots the real backend once per test session and points it at a fake LLM.

Scope of this layer: the HTTP + WebSocket surface that `yagent-web` consumes, and
nothing else. If an assertion here fails, a browser would have broken too.
"""

from __future__ import annotations

import os
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path

import pytest
import requests

from fake_llm import FakeLlm

REPO_ROOT = Path(__file__).resolve().parents[2]
STARTUP_TIMEOUT_S = 90


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def fake_llm():
    llm = FakeLlm()
    yield llm
    llm.close()


@pytest.fixture(scope="session")
def backend(fake_llm):
    """`tsx src/index.ts --web` on a throwaway workspace. Yields its base URL."""
    port = _free_port()
    workspace = tempfile.mkdtemp(prefix="yagent-api-test-")

    env = {
        **os.environ,
        # Same isolation the vitest setup applies: never read the developer's .env.
        "DOTENV_CONFIG_PATH": str(REPO_ROOT / "tests" / ".env.test"),
        "WORKSPACE_DIR": workspace,
        "BILLING_FILE": str(REPO_ROOT / "tests" / "fixtures" / "billing.json"),
        "OPENAI_API_KEY": "test-key",
        "OPENAI_BASE_URL": fake_llm.base_url,
        "OPENAI_MODEL": "test/model-a",
        "MODEL_CONTEXT_TOKENS": "100000",
        "WEB_PORT": str(port),
        "ENABLE_WEB": "true",
        "ENABLE_TRIAGE": "false",
        "ENABLE_STREAMING": "false",
        "ALLOW_SHELL": "false",
        "ALLOW_BROWSER": "false",
        "MAX_ITERATIONS": "3",
    }
    env.pop("DISCORD_TOKEN", None)

    proc = subprocess.Popen(
        ["npx", "tsx", "src/index.ts", "--web"],
        cwd=REPO_ROOT,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        text=True,
    )

    base = f"http://127.0.0.1:{port}"
    deadline = time.time() + STARTUP_TIMEOUT_S
    while time.time() < deadline:
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            pytest.fail(f"backend exited during startup (code {proc.returncode}):\n{out}")
        try:
            if requests.get(f"{base}/api/roles", timeout=1).ok:
                break
        except requests.RequestException:
            time.sleep(0.3)
    else:
        proc.kill()
        pytest.fail(f"backend did not become ready within {STARTUP_TIMEOUT_S}s")

    yield base

    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
    shutil.rmtree(workspace, ignore_errors=True)

