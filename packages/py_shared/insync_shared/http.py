from __future__ import annotations

import json
import os
import time
from http.server import BaseHTTPRequestHandler
from typing import Any


class JsonHandler(BaseHTTPRequestHandler):
    service_name = "service"

    def handle_one_request(self) -> None:
        self._request_started_at = time.perf_counter()
        super().handle_one_request()

    def log_request(self, code: int | str = "-", size: int | str = "-") -> None:
        # Query strings may contain legacy bearer-link credentials.
        target = getattr(self, "path", "").partition("?")[0]
        elapsed_ms = (time.perf_counter() - self._request_started_at) * 1000
        self.log_message('"%s %s %s" %s %s %.3fms',
                         getattr(self, "command", "-"), target,
                         getattr(self, "request_version", "-"), str(code), str(size), elapsed_ms)

    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin", "")
        allowed = {
            item.strip()
            for item in os.environ.get(
                "INSYNC_ALLOWED_ORIGINS",
                "http://localhost:3000,http://127.0.0.1:3000",
            ).split(",")
            if item.strip()
        }
        if origin and origin in allowed:
            self.send_header("access-control-allow-origin", origin)
            self.send_header("access-control-allow-credentials", "true")
            self.send_header("vary", "Origin")
        self.send_header("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
        self.send_header("access-control-allow-headers", "Content-Type, Authorization, x-insync-service-token, x-agent-session-id")

    def send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def send_health(self, extra: dict[str, Any] | None = None) -> None:
        self.send_json(200, {"ok": True, "service": self.service_name, **(extra or {})})

    def log_message(self, format: str, *args: Any) -> None:
        import sys
        sys.stderr.write("%s - - [%s] %s\n" %
                         (self.address_string(),
                          self.log_date_time_string(),
                          format%args))
