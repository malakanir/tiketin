# ticketing-engine

A polyglot microservices exercise: **seat-level ticket allocation under contention**, built across four runtimes so that each one is chosen for a reason instead of a résumé line.

> **This is an engineering showcase, not a business.** Read `docs/adr/0001-polyglot-service-split.md` before judging the architecture, and `docs/adr/0008-security-controls.md` for the part that is actually unusual.

---

## Why this domain

In 2017 Songkick shut down its ticketing business. It had a product good enough that a competitor's employees committed federal crimes to read its systems — retained credentials, enumerable draft-ticket URLs, and an internal tool that accepted someone else's login. In 2020 Ticketmaster entered a deferred prosecution agreement with the US DOJ and paid a $10M criminal fine over that intrusion.

Songkick did not die from bad engineering. It died because it did not control access to inventory, and because its revenue depended on the company it sued. Those are distribution problems, and no amount of code fixes them.

So this project deliberately practises only the part an engineer actually controls:

1. **Correctness under contention** — 10,000 buyers, 500 seats, exactly 500 sold.
2. **Fairness in allocation** — anti-scalping controls that are measured, not asserted.
3. **The security controls that were bypassed** — mapped to the five counts in the DOJ agreement.

It is not a plan to compete with Live Nation, and should not be read as one.

Sources: DOJ press release (Dec 2020) · NYT (Jan 2018) · Variety (Oct 2017).

---

## Services

| Service | Stack | Port | Owns |
|---|---|---|---|
| `catalog` | Django 6 / DRF | 8001 | Events, artists, venues, seat maps, promoter back-office |
| `inventory` | Spring Boot 3 (Java 21) | 8002 | Seat holds, allocation ledger, pricing tiers, booking saga |
| `payments` | ASP.NET Core 8 | 8003 | Charges, refunds, promoter settlement, idempotency |
| `edge` | Go 1.23 + Fiber | 8000 | Admission control, rate limiting, WebSocket availability, JWT |

Each service owns its own database. No shared tables. See `docs/adr/0002-data-ownership.md`.

## Clients

| App | Stack | Port | Owns |
|---|---|---|---|
| `apps/web` | Vite 6 + React 19 + TypeScript | 5173 | Buyer flow: event → waiting room → hold → checkout |

The promoter back-office is Django Admin, not a second React app. See `docs/adr/0011-frontend-react.md`.

---

## Quick start

```bash
# infra only — postgres, redis, nats, jaeger
docker compose up -d

# infra + the four services + web client (http://localhost:5173)
# first run seeds demo catalog data; catalog applies Django migrations in its
# entrypoint before gunicorn starts
SEED_DEMO=1 docker compose --profile apps up -d --build

# frontend dev server (proxies /api to the edge on :8000)
cd apps/web
npm install
npm run dev
```

| Endpoint | URL |
|---|---|
| Web app (dev) | http://localhost:5173 |
| Edge API | http://localhost:8000 |
| Jaeger UI | http://localhost:16686 |
| NATS monitoring | http://localhost:8222 |

---

## Repository layout

```
ticketing-engine/
├── README.md
├── docker-compose.yml
├── .env.example
├── apps/
│   └── web/                     # React buyer flow (ADR-0011)
├── docs/
│   └── adr/                     # architecture decision records (start at 0001)
├── contracts/
│   ├── openapi/                 # one spec per service, written before the service
│   └── events/                  # async event catalog + schema versions
├── services/
│   ├── catalog/                 # Django
│   ├── inventory/               # Spring Boot
│   ├── payments/                # ASP.NET Core
│   └── edge/                    # Go Fiber
├── infra/
│   └── postgres/init/           # one database per service
└── loadtest/
    └── k6/                      # oversell, fairness, chaos scenarios
```

---

## Invariants

These are non-negotiable. A change that weakens one of these needs a new ADR that supersedes the old one.

1. **No oversell, ever.** `sold + held <= capacity` is enforced in the database, not only in Redis.
2. **Every hold expires.** A hold without a TTL is a bug that locks a seat forever.
3. **Every money movement is idempotent and auditable.** No double charge, no silent refund.
4. **One trace spans all four services.** If a booking cannot be followed end-to-end, it is not done.
5. **Fail closed on inventory.** If the cache is unreachable, refuse the sale rather than risk overselling.

---

## Non-goals (v1)

- Competing with Live Nation, or any commercial intent whatsoever.
- A resale / secondary market. Legal and fraud surface is out of scope.
- Real venue seat maps. General-admission sections only.
- Kubernetes, Kafka, service mesh. Docker Compose and NATS are enough to learn the hard parts.
- Mobile app. One web client or Swagger is enough.

---

## Progress

| Piece | State |
|---|---|
| ADR-0001 … 0011 | written |
| API contracts (3 OpenAPI + event catalog) | written |
| Infrastructure (compose, per-service databases) | validated with `docker compose config`; full stack (infra + four services + web) starts and passes the smoke test |
| `catalog` (Django) | **implemented, 38 tests passing, smoke-tested over HTTP** in its container (migrations run in `entrypoint.sh`; image on Python 3.14 for stdlib `uuid.uuid7()`); OpenTelemetry server spans exported via OTLP/HTTP, `event_id` attribute set |
| `apps/web` (React) | development identity or opt-in OIDC Authorization Code + PKCE; in-memory access tokens, identity-bound admission and checkout; typechecks and builds |
| `inventory` (Spring) | **implemented minimal** (holds/confirm/release/expiry, one 300-second HELD-only extension with persisted idempotent mutation responses, Redis Lua + Postgres ledger, outbox, transition audit, admission verify); Docker image built, smoke-tested, load-tested; Micrometer→OTel spans exported via OTLP/HTTP |
| `payments` (ASP.NET Core) | **implemented minimal** (charges/refunds/settlements, idempotency store, audit, outbox, bearer-auth identity with development tokens or opt-in external OIDC/MFA ([ADR-0012](docs/adr/0012-external-oidc.md))); Docker image built, smoke-tested, retry-storm tested; OpenTelemetry ASP.NET Core + HttpClient spans; drives the hold saga (auto-confirm on success, compensating release on decline, same trace context) |
| `edge` (Go) | **implemented minimal** (health, admission, admission-token verification before rate limiting/proxying holds, proxies to catalog/inventory/payments, trace context, `/ws/availability` fan-out with one poller per event); OpenTelemetry server spans + `otelhttp` client spans exported via OTLP/HTTP; `go test ./...` passes |
| Load test evidence | ADR-0001 evidence in `loadtest/reports/2026-12-16-summary.md`; ADR-0010 scenarios 2–5 in `loadtest/reports/2026-12-16-adr0010-scenarios.md` (2 PASS, 3 partial/TTL only + active compensation added 2026-12-17, 4 PASS, 5 PASS after edge Redis rate limiting) |
| End-to-end smoke test | `loadtest/smoke-e2e.mjs` against the composed stack: 31/31 checks passing (2026-12-26), including authenticated buyer charges and WS fan-out |
| Tracing evidence | `loadtest/verify-tracing.mjs` against Jaeger: 23/23 checks passing (2026-12-26) — one booking trace with 4 services / 23 spans / no broken parent links / `event_id`+`hold_id` attributes; declined charge shows the compensating release in the same trace |
| Security tests (ADR-0008/0012) | Development security **47/47** passed (2026-12-26); `node security/verify-oidc.mjs` passed **26/26 checks (2026-12-26)** with a local RSA fixture, including checkout account ownership, token/private-key log-leak checks, and development-mode restoration. Hosted-provider enrollment/rotation and browser E2E against a real user agent remain deployment work. [Security details](security/README.md) |

## Definition of done

The project is finished when a single command produces a report showing:

- 10,000 concurrent buyers against 500 GA seats and 200 assigned seats
- exactly 500 and 200 sold, zero oversell, zero negative inventory
- p99 under the target in `docs/adr/0010-load-test-acceptance.md`
- one Jaeger trace covering catalog → inventory → payments → edge
- a killed payment service mid-saga leaves no orphaned seat holds
