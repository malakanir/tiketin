"""Trace context propagation and OpenTelemetry spans (ADR-0009).

The browser generates the `traceparent` header, so the trace starts at the
user's click. This middleware adopts it, opens a server span, exports it to
Jaeger over OTLP/HTTP when OTEL_EXPORTER_OTLP_ENDPOINT is set, and keeps the
trace id in a contextvar so every log line carries it.
"""

from __future__ import annotations

import contextvars
import logging
import os
import re
import uuid
from typing import Any

from opentelemetry import propagate
from opentelemetry import trace as otel_trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.trace import SpanKind, Status, StatusCode, Tracer

_trace_id: contextvars.ContextVar[str | None] = contextvars.ContextVar("trace_id", default=None)
_tracer: Tracer | None = None
_UUID_SEGMENT = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def _get_tracer() -> Tracer:
    """Build the provider lazily so gunicorn workers created after fork each
    get their own exporter. SimpleSpanProcessor exports synchronously: there
    is no background thread to lose across a fork, at the cost of one HTTP
    round-trip to the collector when a span ends."""
    global _tracer
    if _tracer is None:
        provider = TracerProvider(resource=Resource.create({"service.name": "catalog"}))
        endpoint = os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "")
        if endpoint:
            provider.add_span_processor(
                SimpleSpanProcessor(OTLPSpanExporter(endpoint=endpoint.rstrip("/") + "/v1/traces"))
            )
        _tracer = provider.get_tracer("events")
    return _tracer


def current_trace_id() -> str | None:
    return _trace_id.get()


def set_business_attributes(**attributes: Any) -> None:
    """Attach business identifiers to the current span (ADR-0009 rule 3)."""
    span = otel_trace.get_current_span()
    for key, value in attributes.items():
        if value is not None:
            span.set_attribute(key, str(value))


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


def _span_name(request) -> str:
    # Span names stay low-cardinality: identifiers are collapsed to :id.
    return f"{request.method} {_UUID_SEGMENT.sub(':id', request.path)}"


class TraceContextMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        carrier = {"traceparent": request.headers.get("traceparent", "")}
        tracestate = request.headers.get("tracestate")
        if tracestate:
            carrier["tracestate"] = tracestate
        parent = propagate.extract(carrier)

        tracer = _get_tracer()
        with tracer.start_as_current_span(
            _span_name(request),
            context=parent,
            kind=SpanKind.SERVER,
            attributes={
                "http.request.method": request.method,
                "url.path": request.path,
            },
            record_exception=False,
        ) as span:
            trace_id = format(span.get_span_context().trace_id, "032x")
            token = _trace_id.set(trace_id)
            try:
                response = self.get_response(request)
            except Exception as exc:
                span.record_exception(exc)
                span.set_status(Status(StatusCode.ERROR, type(exc).__name__))
                raise
            finally:
                _trace_id.reset(token)

            span.set_attribute("http.response.status_code", response.status_code)
            if response.status_code >= 500:
                span.set_status(Status(StatusCode.ERROR, "server error"))
            response["X-Trace-Id"] = trace_id
            return response


class TraceIdFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        record.trace_id = _trace_id.get() or "-"
        return True
