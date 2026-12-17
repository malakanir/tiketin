# ADR-0005: Eventing transport — NATS JetStream

- Status: Accepted
- Date: 2026-05-01

## Context

Cross-service facts must travel without a distributed transaction: a hold was created, a payment succeeded, a refund was issued. Four runtimes must agree on a wire format, and we need at-least-once delivery with a way to replay recent events while debugging.

The honest constraint: this is a single-developer learning project on one machine. Any transport that needs an operator, Zookeeper, or a second week of setup will cost more than it teaches.

## Options considered

| # | Option | Pros | Cons |
|---|---|---|---|
| A | Kafka (+ schema registry) | Industry default; real replay; strong ecosystem | Heavy locally, JVM-centric tooling, days of setup before the first message |
| B | RabbitMQ | Very familiar; good routing (topics, headers); simple DLX | Weaker replay story; AMQP clients vary in quality across four runtimes |
| C | NATS JetStream | Single binary, sub-ms, JetStream gives persistence + replay + KV, first-class clients in Go/Java/.NET/Python | Smaller community; fewer tutorials when something breaks |
| D | Postgres as a queue (`LISTEN/NOTIFY` + table) | No new infrastructure | You end up writing a broker; no replay, no fan-out, painful at scale |

## Decision

**Option C: NATS JetStream**, with `-js` enabled, one stream per bounded context (`catalog.events`, `inventory.events`, `payments.events`) and durable consumers.

Why: it is the only option that gives persistence and replay without a second week of setup, and it has genuinely good clients in all four languages we use — which matters more than throughput here.

Two rules that make the choice reversible:

1. **Envelope, not payload.** Every event is `{ id, type, version, occurred_at, trace_id, producer, data }`. The same envelope would work over Kafka unchanged, so a migration is a transport swap, not a redesign.
2. **Transactional outbox in every publisher.** Write the event to `outbox` in the same transaction as the state change; a relay publishes to NATS. This removes the "saved but not published" failure class entirely.

## Consequences

**Easier:** `docker compose up` gets you a broker; debugging means reading a stream; replay is a CLI flag.

**Harder:** no schema registry, so versioning discipline is manual — enforced by the envelope `version` field and contract tests in `contracts/events/`.

**Committed to:** at-least-once delivery, therefore **every consumer must be idempotent** and deduplicate on `event.id`.

## Evidence

- Publish 100k events, then replay a consumer from the beginning: no duplicated side effects (verified by ledger counts).
- Kill the broker for 60 s during a sale: the outbox relay catches up with zero lost events.
- Migration cost test: would swapping NATS for Kafka touch more than the relay and consumer boilerplate? If yes, the envelope design failed.

## References

- ADR-0002 (data ownership), ADR-0004 (hold saga)
- `contracts/events/` for the event catalog
