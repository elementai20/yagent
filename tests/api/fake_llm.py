"""A minimal OpenAI-compatible endpoint, in Python.

The vitest suite drives the loop in-process; this layer drives the *deployed shape* —
a real `node dist/index.js --web` process, reached over HTTP and WebSocket, exactly as
`yagent-web` reaches it. That process needs somewhere to send LLM calls, so this is the
Python twin of `tests/fakes/openai-server.ts`. It is deliberately smaller: contract
tests here assert on the API surface, not on loop behaviour.
"""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802 - name fixed by BaseHTTPRequestHandler
        length = int(self.headers.get("content-length", 0))
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            body = {}

        self.server.requests.append(body)  # type: ignore[attr-defined]
        reply = self.server.replies.pop(0) if self.server.replies else "ok"  # type: ignore[attr-defined]

        payload = {
            "id": "chatcmpl-fake",
            "object": "chat.completion",
            "created": 1700000000,
            "model": body.get("model", "fake-model"),
            "provider": "DeepInfra",
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": reply},
                    "finish_reason": "stop",
                }
            ],
            "usage": {"prompt_tokens": 42, "completion_tokens": 7, "total_tokens": 49},
        }
        encoded = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def log_message(self, *_args) -> None:  # silence the default stderr access log
        return


class FakeLlm:
    def __init__(self) -> None:
        self._server = HTTPServer(("127.0.0.1", 0), _Handler)
        self._server.replies = []  # type: ignore[attr-defined]
        self._server.requests = []  # type: ignore[attr-defined]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    @property
    def base_url(self) -> str:
        # "openrouter" in the path keeps the gateway-specific branches live, the same
        # trick the TypeScript fake uses.
        host, port = self._server.server_address[0], self._server.server_address[1]
        return f"http://{host}:{port}/openrouter/api/v1"

    @property
    def requests(self) -> list[dict]:
        return self._server.requests  # type: ignore[attr-defined]

    def enqueue(self, *replies: str) -> None:
        self._server.replies.extend(replies)  # type: ignore[attr-defined]

    def reset(self) -> None:
        self._server.replies.clear()  # type: ignore[attr-defined]
        self._server.requests.clear()  # type: ignore[attr-defined]

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
