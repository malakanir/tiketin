# ADR-0009: Observability and trace propagation

- Status: Accepted
- Date: 2026-05-01

## Context

Four runtimes in four languages means four logging styles, four error formats, and four places to look when a booking fails. Without a shared trace ID, debugging a single failed purchase becomes archaeology.

The specific failure we want to catch: a buyer is charged and the seat is released. Money moved, inventory did not. That bug is nearly invisible in per-service logs and obvious in a trace.

## Decision

1. **W3C Trace Context** everywhere. `traceparent` is propagated across HTTP and embedded in every NATS message envelope as `trace_id`. All four runtimes support this natively via OpenTelemetry.
2. **One collector, one backend.** Jaeger's native OTLP receiver is the one backend. Each service exports OTLP/HTTP spans to `http://jaeger:4318/v1/traces` (`OTEL_EXPORTER_OTLP_ENDPOINT`); `jaeger:4317` (gRPC) stays available for a future OTel Collector fan-out.
3. **Every span carries the business identifiers** `event_id`, `hold_id`, `account_id` as attributes — never as span names. Span names stay low-cardinality.
4. **Structured logs only** (JSON), always including `trace_id`, `service`, `level`. No string concatenation, no PII.
5. **RED metrics per service**: rate, errors, duration — plus the four domain metrics that actually matter:
   - `seats_sold_total` vs `capacity_total` (the oversell canary)
   - `holds_expired_total / holds_created_total`
   - `redis_pg_drift` (from the ADR-0003 reconciler)
   - `secondary_leakage_rate` (from ADR-0007)
6. **A trace is part of the definition of done.** If a booking flow cannot be followed end-to-end in Jaeger, the feature is not finished.

## Consequences

**Easier:** one URL answers "why did this purchase fail".

**Harder:** trace context must be threaded through the outbox relay, which is the usual place it gets lost. Budget explicit work for that.

**Committed to:** no print/console logging in committed code, and a screenshot of one complete trace in the README.

## Evidence

- One booking produces one trace with ≥4 services and ≥8 spans, visible in Jaeger, no broken parent links.
- Kill `payments` mid-saga: the trace shows the failed span plus the compensating release, in one view.
- `redis_pg_drift` is exported and non-zero drift triggers a warning.

### Recorded run — 2026-12-17

Command: `node loadtest/verify-tracing.mjs` against `docker compose --profile apps up -d --build` (Jaeger UI at `http://localhost:16686`, query API at `:16686/api/traces/{traceId}`).

- Booking trace: **23/23 checks passed**. One `traceparent` (browser synthetic parent span) produced one trace with **21 spans across 4 services** (`edge=13` server+client, `inventory=4`, `catalog=2`, `payments=2`). Every `CHILD_OF` reference resolves to a span in the same trace (or the browser's synthetic root). `event_id` (edge, inventory), `hold_id` (inventory, payments) and `account_id` appear as span attributes, never in span names; span names are low-cardinality (`GET /catalog/events/:id`, `http post /holds/{holdId}/confirm`, `POST /charges`).
- Declined-charge trace: **12 spans across 3 services** (`edge=7`, `inventory=3`, `payments=2`). The 402 decline span (`payments` server) is the parent of the `payments` HTTP client span, which is the parent of the `inventory` `POST /holds/{holdId}/release` span — the compensating release and the failed charge appear in one trace, in one view.
- A hard `payments` crash between charge commit and the follow-up inventory call is still covered by the hold TTL sweeper (the dead process cannot emit compensation); see `loadtest/reports/2026-12-16-adr0010-scenarios.md`.
- Not yet done: RED metrics / the four domain metrics are not exported to Jaeger yet, so the `redis_pg_drift` evidence line above is still open.

## References

- ADR-0003, ADR-0004, ADR-0007
