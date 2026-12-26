# ADR-0015: Catalog transactional outbox relay

- Status: Accepted; catalog implementation, with explicitly scoped evidence
- Date: 2026-12-27

## Context

ADR-0005 selects JetStream and an outbox relay. Catalog already committed its
state transition and event insert atomically, but the initial management command
used core NATS and marked all rows after one flush. Worse, an unset `NATS_URL`
logged rows and marked them delivered even though no broker saw them. Neither
behavior proves durable delivery, reconnect catch-up, or idempotent consumption.

This decision covers **catalog only**. It does not claim that payments/inventory
relays, cross-service consumers, compose wiring, or all of ADR-0005's evidence
are complete.

## Decision

1. `python manage.py relay_outbox` drains one pending batch. `--follow` polls
   continuously for deployment under a supervisor. `NATS_URL` is required if
   rows exist; missing configuration and publish errors fail a one-shot command
   without marking any unacknowledged row published.
2. The transport uses nats-py's JetStream API, not core NATS. It declares
   `CATALOG_EVENTS` for `catalog.>` (dots are illegal in NATS stream names) with
   file storage. The existing event type remains the subject. A publish awaits
   its PubAck before `published_at` is written, one row at a time. A later batch
   error does not roll back already recorded progress.
3. Reconnect attempts are finite (`NATS_MAX_RECONNECT_ATTEMPTS=30` by default,
   clamped to at least one), with one-second waits. Pending rows survive a
   failed attempt; `--follow` makes a fresh bounded connection attempt and
   catches up. The publish itself has a ten-second default timeout. These are
   configuration values, not measured outage/performance results.
4. `Nats-Msg-Id` is the stable outbox UUID. The stream has a 120-second default
   duplicate window. This can suppress rapid duplicate broker publishes but is
   not an exactly-once guarantee and is not a substitute for consumer
   idempotence.
5. The existing seven-field envelope and `catalog.event.published` v1 data are
   preserved: `id`, `type`, `version`, `occurred_at`, `trace_id`, `producer`,
   `data`. `trace_id` remains correlation metadata; the relay does **not**
   invent a parent span ID or a fake trace context. Adding a true asynchronous
   span parent would require valid persisted parent context, not just trace_id.
6. `contracts/events/catalog_consumer.py` is a diagnostic durable pull consumer.
   Its durable SQLite audit effect is committed under the event-ID primary key
   before an explicit NATS ACK. Duplicate IDs are acknowledged without another
   effect. Processing failures are NACKed. A post-commit ACK failure is safe
   because redelivery sees the existing ID.

## Verification and evidence

The tests use a scripted asynchronous transport at the same interface as the
real adapter, together with the real Django ORM and isolated catalog test
database. They verify:

- an unset broker URL leaves the row pending and makes the command fail;
- an unavailable connection followed by a healthy one republishes all pending
  rows, records both only after acceptance, and a later drain publishes none;
- a failure on the second item still marks the acknowledged first item, but
  not the second or unattempted third; next drain resumes at the second;
- simulated process death after broker acceptance leaves the row pending, and
  restart publishes the same event ID again before recording delivery;
- bounded reconnect arguments, stream declaration, `Nats-Msg-Id` headers, and
  awaiting the real JetStream publish method through a mocked nats connection;
- the existing fixture's producer, v1 type, trace ID and data are unchanged;
- consumer duplicates, restart persistence, post-commit ACK loss, and malformed
  messages produce one effect / no premature acknowledgement as appropriate.

Run the isolated suites (no shared compose or external services required):

```powershell
cd services/catalog
python manage.py test
cd ../..
python -m unittest discover -s contracts/events -p "test_*.py" -v
```

A checked-in v1 fixture is at
`contracts/events/fixtures/catalog-event-published-v1.json`.

## Replay and operational limits

- Keep the diagnostic SQLite database on durable storage. `--replay` deletes
  only the explicitly named diagnostic durable, then recreates it with
  `DeliverPolicy.ALL`; it does not delete the stream. Live shared-consumer
  replay/reset still needs the integrating service's operational procedure.
- Stream replication/retention sizing, backups, durable deployment, alerts and
  service supervision are not implemented here. A single relay invocation does
  not start with the web application. Parent integration must add the relay
  process and any real domain consumers.
- One relay stops a batch at its first failed publish to retain simple ordering.
  Concurrent relays may duplicate an in-flight row; conditional updates avoid
  clearing `published_at`, while stable IDs and consumer deduplication preserve
  correctness. No ordered cross-replica guarantee is claimed.
- Transport-failure tests are deterministic unit evidence, not a live 60-second
  broker-kill experiment, a 100k-event throughput claim, or proof of the other
  bounded contexts. No duration or performance evidence is inferred from them.
