"""Trace context propagation (ADR-0009).

The browser generates the `traceparent` header, so the trace starts at the
user's click. We only adopt it here; each service forwards it downstream via the
outbox envelope's `trace_id`.
"""

from __future__ import annotations

import contextvars
import logging
import uuid

_trace_id: contextvars.ContextVar[str | None] = contextvars.ContextVar("trace_id", default=None)


def current_trace_id() -> str | None:
    return _trace_id.get()


def parse_traceparent(value: str) -> str | None:
    """Return the trace-id from a W3C traceparent, or None if malformed."""
    parts = value.strip().split("-")
    if len(parts) != 4 or parts[0] != "00":
        return None
    trace_id = parts[1]
    if len(trace_id) != 32 or any(c not in "0123456789abcdef" for c in trace_id):
        return None
    if trace_id == "0" * 32:
        return None
    return trace_id


class TraceContextMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        trace_id = parse_traceparent(request.headers.get("traceparent", "")) or uuid.uuid4().hex
        token = _trace_id.set(trace_id)
        try:
            response = self.get_response(request)
            response["X-Trace-Id"] = trace_id
            return response
        finally:
            _trace_id.reset(token)


class TraceIdFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        record.trace_id = _trace_id.get() or "-"
        return True
