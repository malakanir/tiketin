# ADR-0009: Observability and trace propagation

- Status: Accepted
- Date: 2026-05-01

## Context

Four runtimes in four languages means four logging styles, four error formats, and four places to look when a booking fails. Without a shared trace ID, debugging a single failed purchase becomes archaeology.

The specific failure we want to catch: a buyer is charged and the seat is released. Money moved, inventory did not. That bug is nearly invisible in per-service logs and obvious in a trace.

## Decision

1. **W3C Trace Context** everywhere. `traceparent` is propagated across HTTP and embedded in every NATS message envelope as `trace_id`. All four runtimes support this natively via OpenTelemetry.
2. **One collector, one backend.** OTel Collector → Jaeger (already in Compose). Services export OTLP to `jaeger:4317`.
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

## References

- ADR-0003, ADR-0004, ADR-0007
