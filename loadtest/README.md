# Load tests

The point of this directory is that **a k6 summary cannot prove anything**. It reports what the client saw. Overselling is a fact about the database, so every run ends with a ledger query.

Scenarios are specified in `docs/adr/0010-load-test-acceptance.md`.

| File | Scenario | Status |
|---|---|---|
| `k6/stampede.js` | 10k VUs vs 500 GA | run 2026-12-16, zero oversell; see `reports/2026-12-16-summary.md` |
| `k6/admission-compare.js` | edge vs Django admission at 10k VUs (ADR-0001) | run 2026-12-16 |
| `k6/payments-retry.js` | payments idempotency-key retry storm (ADR-0001) | run 2026-12-16 |
| `k6/expiry.js` | hold expiry reclamation | PASS 2026-12-16 (200/200 expired, capacity restored) |
| `k6/payment-kill.js` | kill payments mid-saga | PARTIAL 2026-12-16 (TTL safety net PASS, no compensation saga yet); 2026-12-17 active compensation implemented and verified by `verify-tracing.mjs` (decline → release); crash between commit and inventory call still relies on TTL |
| `k6/redis-kill.js` | fail-closed on cache loss | PASS 2026-12-16 (380/380 HTTP 503, zero holds) |
| `k6/fairness.js` | bot fleet vs honest client | PASS 2026-12-16 after edge Redis rate limit (bot 1.00× honest; shared instrument bucket) |

## Functional smoke test

`smoke-e2e.mjs` (Node 22+, no dependencies) walks the whole stack through the edge after `SEED_DEMO=1 docker compose --profile apps up -d --build`:

```powershell
node loadtest/smoke-e2e.mjs
```

It checks health, the catalog proxy, a hold → idempotent replay → conflict → charge → confirm → release-twice sequence against the Postgres/Redis ledger, the edge rate limit (429 + `Retry-After`), trace headers, `/ws/availability` fan-out to two clients, that `/inventory/admin/*` is blocked at the edge, and the web container's `/api` proxy. It exits non-zero on any failure.

## Trace verification

`verify-tracing.mjs` (Node 22+, no dependencies) checks the ADR-0009 tracing definition of done against a running stack and Jaeger's query API:

```powershell
node loadtest/verify-tracing.mjs
```

1. **Booking trace** — one `traceparent` through catalog read → admission → hold → charge (payments auto-confirms) → confirm → availability. Polls `http://localhost:16686/api/traces/{traceId}` until `edge`, `catalog`, `inventory`, and `payments` have reported, then asserts ≥4 services, ≥8 spans, no broken `CHILD_OF` links, `event_id`/`hold_id` attributes present, edge server+client spans, and parent links across HTTP hops (catalog under edge, inventory confirm under payments).
2. **Decline trace** — a charge for an account containing `decline` returns 402; the script asserts the hold was released before the TTL (`available=1, held=0, sold=0`) and that the inventory release span is a child of the payments client span, itself a child of the charge server span, in the same trace, carrying `hold_id`.

Env overrides: `EDGE_URL` (default `http://localhost:8000`), `INVENTORY_DIRECT_URL` (`http://localhost:8002`), `JAEGER_URL` (`http://localhost:16686`). The services need `OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318`, which Compose sets for all four.

## Running

```powershell
./run.ps1 -Scenario stampede
```

## Reporting

Each run writes artifacts to `reports/`:

- `last-stampede.json` — raw k6 metrics
- `<timestamp>-stampede.txt` — ledger counts from Postgres

Then hand-write `reports/<date>-summary.md` with the ADR-0010 table filled in, and link it from the root README. Numbers you cannot reproduce on documented hardware are worth less than no numbers.

The 2026-12-16 ADR-0001 evidence run (stampede, inventory lock-wait, edge vs Django admission, payments retry storm) is in `reports/2026-12-16-summary.md`. The ADR-0010 scenarios 2–5 are in `reports/2026-12-16-adr0010-scenarios.md`. The Django comparison harness lives in `django_equivalent/` and is a benchmark, not a product service.
