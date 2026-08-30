"""The gate in front of a public URL: /api/* and /ws both, or neither.

The reason both are here in one file is the failure this feature exists to fix. Locking
only the REST side is theatre — a `send` frame on /ws starts a real, billable turn with
exactly the privileges /api/dispatch has, so an attacker simply walks through whichever
door was left open.

Tokens are minted here with PyJWT rather than obtained by driving Google's consent
screen. That is the same bet the vitest suite makes with its fake LLM endpoint: pin the
*wire format* the browser will actually present, so the test survives the implementation
being rewritten underneath it.
"""

from __future__ import annotations

import time

import jwt
import pytest
import requests
from websocket import WebSocketBadStatusException, create_connection

from conftest import AUTH_JWT_SECRET


def _token(email: str = "yale@example.com", ttl_s: int = 900, secret: str = AUTH_JWT_SECRET) -> str:
    now = int(time.time())
    return jwt.encode(
        {
            "sub": "google-pytest-1",
            "email": email,
            "iss": "yagent",
            "aud": "yagent-web",
            "iat": now,
            "exp": now + ttl_s,
        },
        secret,
        algorithm="HS256",
    )


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


# ----------------------------------------------------------------- the REST gate


def test_api_is_closed_without_a_token(backend_auth):
    for path in ("/api/roles", "/api/sessions", "/api/usage", "/api/rooms"):
        r = requests.get(backend_auth + path, timeout=10)
        assert r.status_code == 401, f"{path} answered {r.status_code} to an anonymous caller"


def test_dispatch_is_closed_without_a_token(backend_auth):
    # The endpoint that spends money. 202 here would mean anyone who can reach the port
    # can run turns on the operator's key.
    r = requests.post(
        backend_auth + "/api/dispatch",
        json={"roleId": "pm", "text": "spend my budget"},
        timeout=10,
    )
    assert r.status_code == 401


def test_api_opens_with_a_valid_token(backend_auth):
    r = requests.get(backend_auth + "/api/roles", headers=_auth(_token()), timeout=10)
    assert r.status_code == 200
    assert isinstance(r.json()["roles"], list)


@pytest.mark.parametrize(
    "token,label",
    [
        ("not-a-jwt", "garbage"),
        (_token(ttl_s=-30), "expired"),
        (_token(secret="a-different-secret-entirely-here"), "signed with the wrong key"),
    ],
)
def test_api_rejects_a_bad_token(backend_auth, token, label):
    r = requests.get(backend_auth + "/api/roles", headers=_auth(token), timeout=10)
    assert r.status_code == 401, f"a {label} token was accepted"


def test_auth_config_is_readable_before_signing_in(backend_auth):
    # The SPA has to know whether to render a sign-in screen, and it has no credentials
    # yet when it asks.
    r = requests.get(backend_auth + "/api/auth/config", timeout=10)
    assert r.status_code == 200
    assert r.json()["enabled"] is True


def test_refresh_without_a_cookie_is_401_not_500(backend_auth):
    r = requests.post(backend_auth + "/api/auth/refresh", timeout=10)
    assert r.status_code == 401


def test_sign_in_redirects_to_google(backend_auth):
    r = requests.get(backend_auth + "/api/auth/google/start", timeout=10, allow_redirects=False)
    assert r.status_code == 302
    loc = r.headers["location"]
    assert loc.startswith("https://accounts.google.com/")
    # PKCE and state both have to be on the wire, or the handshake is not the one the
    # callback validates.
    assert "code_challenge=" in loc and "code_challenge_method=S256" in loc
    assert "state=" in loc
    assert "yagent_oauth=" in r.headers.get("set-cookie", "")


def test_callback_without_the_state_cookie_is_refused(backend_auth):
    # The CSRF case: a login this browser never started.
    r = requests.get(
        backend_auth + "/api/auth/google/callback?code=whatever&state=forged",
        timeout=10,
        allow_redirects=False,
    )
    assert r.status_code == 302
    assert "auth_error=bad_state" in r.headers["location"]


# ------------------------------------------------------------------- the WS gate


def test_ws_is_closed_without_a_token(backend_auth):
    with pytest.raises(WebSocketBadStatusException) as e:
        create_connection(backend_auth.replace("http://", "ws://") + "/ws", timeout=10)
    assert e.value.status_code == 401


def test_ws_is_closed_with_a_bad_token(backend_auth):
    with pytest.raises(WebSocketBadStatusException):
        create_connection(
            backend_auth.replace("http://", "ws://") + "/ws?token=not-a-jwt", timeout=10
        )


def test_ws_opens_with_a_valid_token(backend_auth):
    ws = create_connection(
        backend_auth.replace("http://", "ws://") + f"/ws?token={_token()}", timeout=10
    )
    try:
        assert ws.connected
    finally:
        ws.close()


# --------------------------------------------------- the gate is genuinely optional


def test_unconfigured_server_is_wide_open(backend):
    """The default `backend` fixture sets no AUTH_* at all.

    Pinned deliberately: this is the behaviour every other test in the suite relies on,
    and it is also the exact footgun a public deployment has to avoid — which is why
    the server prints a DISABLED warning at startup instead of staying quiet about it.
    """
    assert requests.get(backend + "/api/roles", timeout=10).status_code == 200
    assert requests.get(backend + "/api/auth/config", timeout=10).json()["enabled"] is False


def test_sign_in_lands_on_the_ui_not_the_api(backend_auth):
    """After the handshake the browser must end up on the UI.

    The failure this pins is one that looks like a broken login and isn't: with a
    separately-deployed frontend, falling back to '/' drops the user on the *backend's*
    root — in dev, a "this port is the API, not the UI" notice — even though the sign-in
    succeeded and the cookie was set. WEB_ORIGIN already says where the UI lives, so it
    is enough on its own.
    """
    r = requests.get(
        backend_auth + "/api/auth/google/callback?error=access_denied",
        timeout=10,
        allow_redirects=False,
    )
    assert r.status_code == 302
    # backend_auth runs with no WEB_ORIGIN, so this is the '/' fallback.
    assert r.headers["location"].startswith("/?auth_error=access_denied")


def test_split_deploy_sends_the_browser_back_to_the_ui(backend_auth_split):
    """WEB_ORIGIN alone is enough — AUTH_SUCCESS_REDIRECT is the override, not the switch."""
    r = requests.get(
        backend_auth_split + "/api/auth/google/callback?error=access_denied",
        timeout=10,
        allow_redirects=False,
    )
    assert r.status_code == 302
    assert r.headers["location"].startswith("http://localhost:4321/?auth_error=access_denied")


def test_split_deploy_offers_credentials_to_the_named_origin_only(backend_auth_split):
    """The refresh cookie is only ever offered to the origin named in WEB_ORIGIN.

    Reflecting an arbitrary origin *with* credentials would let any page on the internet
    call /api/auth/refresh with the visitor's cookie and read back a working token.
    """
    ok = requests.options(
        backend_auth_split + "/api/auth/refresh",
        headers={"Origin": "http://localhost:4321", "Access-Control-Request-Method": "POST"},
        timeout=10,
    )
    assert ok.headers.get("access-control-allow-origin") == "http://localhost:4321"
    assert ok.headers.get("access-control-allow-credentials") == "true"

    evil = requests.options(
        backend_auth_split + "/api/auth/refresh",
        headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"},
        timeout=10,
    )
    assert evil.headers.get("access-control-allow-origin") != "https://evil.example"


def test_several_frontends_can_talk_to_one_backend(backend_auth_split):
    """`WEB_ORIGIN` is a list, because one machine really does serve several at once.

    A dev server, a tunnel a phone reaches, and the monolith are all correct at the
    same time; a single value silently breaks the two it is not — which is exactly how
    a working setup turned into a grey "disconnected" dot with no error anywhere.

    The list is still an allowlist: a listed origin is echoed back, an unlisted one
    never is. Reflecting an arbitrary origin *with* credentials is what would let any
    page call /api/auth/refresh with the visitor's cookie.
    """
    listed = "http://localhost:4321"
    r = requests.get(f"{backend_auth_split}/api/auth/config", headers={"Origin": listed}, timeout=10)
    assert r.headers.get("access-control-allow-origin") == listed
    assert r.headers.get("access-control-allow-credentials") == "true"

    evil = requests.get(
        f"{backend_auth_split}/api/auth/config", headers={"Origin": "https://evil.example"}, timeout=10
    )
    assert evil.headers.get("access-control-allow-origin") != "https://evil.example"
