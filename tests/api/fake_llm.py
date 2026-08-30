"""A minimal OpenAI-compatible endpoint, in Python.

The vitest suite drives the loop in-process; this layer drives the *deployed shape* —
a real `node dist/index.js --web` process, reached over HTTP and WebSocket, exactly as
`yagent-web` reaches it. That process needs somewhere to send LLM calls, so this is the
Python twin of `tests/fakes/openai-server.ts`. It is deliberately smaller: contract
tests here assert on the API surface, not on loop behaviour.

It answers a request that asked to stream with SSE, and only a non-streaming request
with a JSON document. Every LLM call this backend makes now streams — pi is
stream-first, so `complete()` is a stream consumed to the end — and a client reading
SSE out of a JSON body sees an empty stream, i.e. a turn that fails for a reason that
has nothing to do with the API surface these tests are about.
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
        # A reply may be plain text, or a tool call: {"tool": name, "args": {...}}.
        # The loop only advances through tool calls, so a suite that wants to drive a
        # multi-step flow end to end (open a task, submit a spec, record a result)
        # cannot do it with text alone.
        tool_call = None
        if isinstance(reply, dict):
            tool_call = {
                "id": reply.get("id", "call_fake"),
                "type": "function",
                "function": {
                    "name": reply["tool"],
                    "arguments": json.dumps(reply.get("args", {}), ensure_ascii=False),
                },
            }
            reply = ""

        model = body.get("model", "fake-model")
        usage = {"prompt_tokens": 42, "completion_tokens": 7, "total_tokens": 49}
        head = {
            "id": "chatcmpl-fake",
            "object": "chat.completion.chunk",
            "created": 1700000000,
            "model": model,
            # OpenRouter's non-standard upstream attribution, which the ledger records.
            "provider": "DeepInfra",
        }

        if body.get("stream"):
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.send_header("cache-control", "no-cache")
            self.end_headers()
            if tool_call:
                body_delta = {"tool_calls": [{"index": 0, **tool_call}]}
                finish = "tool_calls"
            else:
                body_delta = {"content": reply}
                finish = "stop"
            frames = [
                {**head, "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}]},
                {**head, "choices": [{"index": 0, "delta": body_delta, "finish_reason": None}]},
                {**head, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
                # What `stream_options: {include_usage: true}` buys.
                {**head, "choices": [], "usage": usage},
            ]
            for frame in frames:
                self.wfile.write(f"data: {json.dumps(frame)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        payload = {
            **head,
            "object": "chat.completion",
            "choices": [
                {
                    "index": 0,
                    "message": (
                        {"role": "assistant", "content": None, "tool_calls": [tool_call]}
                        if tool_call
                        else {"role": "assistant", "content": reply}
                    ),
                    "finish_reason": "tool_calls" if tool_call else "stop",
                }
            ],
            "usage": usage,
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

    def enqueue(self, *replies) -> None:
        """Queue replies. A str is assistant text; a dict {"tool", "args"} is a tool call."""
        self._server.replies.extend(replies)  # type: ignore[attr-defined]

    def reset(self) -> None:
        self._server.replies.clear()  # type: ignore[attr-defined]
        self._server.requests.clear()  # type: ignore[attr-defined]

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
