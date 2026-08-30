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
    """`tsx src/index.ts --web` on a throwaway workspace. Yields its base URL.

    Auth is OFF here, and every pre-auth test in this suite still passes against it —
    which is the property worth having: configuring nothing leaves the server behaving
    exactly as it did before the gate existed.
    """
    yield from _boot_backend(fake_llm, {})


# The gate's own settings. AUTH_ALLOWED_EMAILS is what a real sign-in would be checked
# against; the gate tests below mint their access token directly, since driving Google's
# consent screen from pytest is not a thing.
AUTH_JWT_SECRET = "pytest-jwt-secret-value-long-enough"
AUTH_ENV = {
    "AUTH_GOOGLE_CLIENT_ID": "pytest-client.apps.googleusercontent.com",
    "AUTH_GOOGLE_CLIENT_SECRET": "pytest-client-secret",
    "AUTH_JWT_SECRET": AUTH_JWT_SECRET,
    "AUTH_ALLOWED_EMAILS": "yale@example.com",
    "AUTH_COOKIE_SECURE": "false",
}


@pytest.fixture(scope="session")
def backend_auth(fake_llm):
    """A second backend with the Google gate switched on. Yields its base URL."""
    yield from _boot_backend(fake_llm, AUTH_ENV)


@pytest.fixture(scope="session")
def backend_two_users(fake_llm):
    """The gate on with **two** people on the allowlist.

    Every other auth fixture has a list of one, which is exactly the configuration in
    which every isolation bug is invisible: one owner means one directory, one abort
    set, and a fan-out that cannot send anyone the wrong thing because there is nobody
    else to send it to.
    """
    yield from _boot_backend(
        fake_llm,
        {
            **AUTH_ENV,
            "AUTH_ALLOWED_EMAILS": "yale@example.com,second@example.com",
            # The startup guard refuses to boot two people while anything still reaches
            # the host. It caught this fixture the moment it landed, which is the point —
            # so the two-user backend is the shape a two-user deploy is actually allowed
            # to have today: no host shell, no PROJECTS_ROOT, no coding harness.
            "ALLOW_CODING_AGENT": "false",
        },
    )


@pytest.fixture(scope="session")
def backend_operator(fake_llm, tmp_path_factory):
    """Two people on the allowlist, **one** of them the operator, host tools left ON.

    This is the configuration the startup guard used to refuse outright, and refusing
    it is why the second account was never exercised against a realistic setup: the
    only way to admit a second person was to turn shell / PROJECTS_ROOT / the coding
    harness off for the operator as well. `src/capabilities.ts` splits "may sign in"
    from "may reach this machine", so the interesting shape is finally bootable — and
    it is the shape a real deploy would have.
    """
    projects = tmp_path_factory.mktemp("projects")
    (projects / "somerepo").mkdir()
    (projects / "somerepo" / "README.md").write_text("machine-disk-only\n", encoding="utf-8")
    yield from _boot_backend(
        fake_llm,
        {
            **AUTH_ENV,
            "AUTH_ALLOWED_EMAILS": "yale@example.com,second@example.com",
            "AUTH_OPERATOR_EMAILS": "yale@example.com",
            "PROJECTS_ROOT": str(projects),
            "ALLOW_CODING_AGENT": "true",
        },
    )


@pytest.fixture(scope="session")
def backend_auth_split(fake_llm):
    """The gate on *and* a separately-deployed frontend (WEB_ORIGIN set).

    The split deploy is where the cookie and redirect rules diverge from the monolith,
    and where a misconfiguration looks like a broken login rather than a broken setting.
    """
    # Two origins, comma-separated: the shape a dev server plus a tunnel actually takes.
    yield from _boot_backend(
        fake_llm, {**AUTH_ENV, "WEB_ORIGIN": "http://localhost:4321,https://phone.example"}
    )


def _boot_backend(fake_llm, extra_env: dict[str, str]):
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
        **extra_env,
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
            # 401 counts as ready: with the gate on, /api/roles answers exactly that,
            # and waiting for a 200 would hang until the startup timeout.
            if requests.get(f"{base}/api/roles", timeout=1).status_code in (200, 401):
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

