# Services

Build them in this order. Each one is useful on its own, and each one teaches a different thing.

## 1. `catalog` — Django 5 + DRF

**Teaches:** contract-first API design, admin as product surface, cacheable reads.

Minimum scope:
- Models: `Artist`, `Venue`, `Event`, `Section` (GA or ASSIGNED), `Seat`.
- Promoter back-office via Django Admin — this is the whole point of choosing Django.
- Public read API per `contracts/openapi/catalog.yaml`.
- Draft events unpublished by default; unpublished IDs return 404 (ADR-0008).

Do not build: image uploads, rich text, search. Add later if the rest works.

## 2. `inventory` — Spring Boot 3

**Teaches:** the actual hard part. Locking, isolation, sagas, idempotency.

Minimum scope:
- `seat_allocation` ledger with the unique constraint and CHECK from ADR-0003.
- Lua script for the Redis fast path.
- `POST /holds`, `confirm`, `release`, `availability`.
- Transactional outbox → NATS.
- TTL sweeper + Redis↔Postgres reconciler with a drift metric.

This service should be the largest by line count. If it isn't, the project is upside down.

## 3. `payments` — ASP.NET Core 8

**Teaches:** money handling, idempotency, audit trails, background jobs.

Minimum scope:
- `charges`, `refunds`, `settlements` per contract.
- Idempotency key store with payload fingerprint (same key + different body = 409).
- `audit_log` table; every read of a private resource writes a row (ADR-0008).
- Short-lived tokens with revocation on disable.

Use integer minor units for money. Never `float`, never `double`.

## 4. `edge` — Go Fiber

**Teaches:** load shedding, concurrency, WebSockets, HMAC tokens.

Minimum scope:
- JWT validation and trace propagation.
- Admission token issue/verify (ADR-0006).
- Per-account rate limiting in Redis.
- WebSocket fan-out of availability snapshots (poll the inventory service, broadcast to clients).
- Proxy routes to the other three.

Routing convention used by `apps/web` (the edge strips the first path segment):

| Public path | Upstream |
|---|---|
| `/catalog/*` | `http://catalog:8001/*` |
| `/inventory/*` | `http://inventory:8002/*` |
| `/payments/*` | `http://payments:8003/*` |
| `/admission` | issued locally by `edge` |
| `/ws/availability` | WebSocket, served locally by `edge` |

## Conventions

- Every service exposes `/health/live` and `/health/ready`.
- Every service emits RED metrics and JSON logs with `trace_id`.
- Every service reads config from env only; no secrets in the repo.
- No service calls another service's database. Ever (ADR-0002).

## Dockerfiles

Each directory has a Dockerfile matching its stack. They are conventional multi-stage builds and will only work once the project scaffolding exists inside that directory. Until then, `docker compose up -d` (infrastructure only) is the supported path.
