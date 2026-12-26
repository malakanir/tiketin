# edge — Go + Fiber

Minimal edge for local development: admission tokens and proxies to catalog, inventory, and payments.

## Routes

| Route | Behavior |
|---|---|
| `GET /health/live`, `GET /health/ready` | Health checks |
| `GET`/`POST /admission?eventId=...` | Places the authenticated/development account in its Redis-backed arrival band. Evenly staged releases are randomized within the band; `200` issues the existing HMAC-SHA256 token (TTL from `ADMISSION_TOKEN_TTL_SECONDS`, default 300 s), while `429 admission_pending` includes `Retry-After` and a queue-status URL. Account is read from `X-Account-Id` (optional, defaults to `anonymous`) only in development. |
| `GET /admission/status?eventId=...` | Returns band-local `not_queued`, `waiting`, or `admitted` state without registering the buyer, issuing a token, or calling development payments bootstrap. In OIDC mode both admission routes require a valid buyer bearer, and the queue/token uses payments' canonical subject. |
| `GET /ws/availability?eventId=...` | WebSocket. One poller per event queries `INVENTORY_URL/events/{eventId}/availability` every `AVAILABILITY_POLL_MS` (default 2000) and broadcasts each JSON snapshot as a text frame to every subscriber of that event. A client that connects between polls first receives the cached latest snapshot. Slow clients skip to the newest snapshot rather than queueing stale ones. Missing `eventId` closes with policy-violation `1008`; a non-upgrade GET returns `426`. |
| `ANY /catalog/*` | Proxies to `CATALOG_URL` with the `/catalog` prefix stripped, preserving method, query, body, headers, and trace context. |
| `POST /inventory/events/:eventId/holds` | Requires a valid `X-Admission-Token` bound to the path event and to the caller's account (header `X-Account-Id` or body `accountId`); missing/invalid/expired/mismatched tokens get `429 admission_required` with `Retry-After: 1` before rate limiting or proxying (ADR-0006). Rate-limited in Redis (fixed 1 s window) per token account and, when the `X-Payment-Instrument` header is present, per shared payment instrument. Over the limit returns `429 rate_limited` with `Retry-After: 1`; Redis down returns `503`. Then proxied to inventory, which verifies the token again. |
| `ANY /inventory/admin/*` | Blocked at the edge (`404 not_found`). Seeding is a dev-only backdoor; call inventory on `:8002` directly. |
| `ANY /inventory/*` | Proxies to `INVENTORY_URL` with the `/inventory` prefix stripped. Inventory verifies the `X-Admission-Token` header. |
| `ANY /payments/*` | Proxies to `PAYMENTS_URL` with the `/payments` prefix stripped. |

Environment: `EDGE_ADDR` (default `:8000`), `CATALOG_URL` (default `http://localhost:8001`), `INVENTORY_URL` (default `http://localhost:8002`), `PAYMENTS_URL` (default `http://localhost:8003`), `REDIS_URL` (default `redis://localhost:6379`), `EDGE_RATE_LIMIT_PER_SECOND` (default `1`), `AVAILABILITY_POLL_MS` (default `2000`), `ADMISSION_TOKEN_SECRET`, `ADMISSION_TOKEN_TTL_SECONDS`, `ADMISSION_RELEASES_PER_BAND` (default `1000` releases per 30-second arrival band), `OTEL_EXPORTER_OTLP_ENDPOINT` (e.g. `http://jaeger:4318`; when unset, spans are created and trace context still propagates but nothing is exported). Queue state survives edge restarts and expires one band beyond the admission-token lifetime. Redis errors return `503 admission_queue_unavailable` rather than bypassing staged release. Development payments bootstrap runs only after release; OIDC bearer validation always runs before queuing.

## Tracing

`internal/telemetry` installs the W3C propagator and an OTel `TracerProvider` (service name `edge`, always-sample, batched OTLP/HTTP exporter to `$OTEL_EXPORTER_OTLP_ENDPOINT/v1/traces`). The request middleware starts a server span (`<METHOD> <low-cardinality route>`, e.g. `GET /catalog/events/:id`) from the incoming `traceparent`, stores the trace id in `Locals("traceId")` for the JSON request log and the `X-Trace-Id` response header, and puts the span context on the Fiber user context. `internal/proxy` uses an `otelhttp` transport, so every proxied call gets a child client span and re-injects `traceparent`; the upstream's own `X-Trace-Id` is not copied back (edge owns that header). Health probes and `/ws/*` skip spans but still produce a trace id. Admission spans carry `event_id` and `account_id`.

## Deliberately not built yet

- JWT validation (real identity belongs to `payments`).

## Run

```bash
go test ./...
ADMISSION_TOKEN_SECRET=dev-only-change-me CATALOG_URL=http://localhost:8012 go run ./cmd/edge
```
