# Event catalog

Every message on the bus uses the same envelope. The envelope is transport-agnostic on purpose (ADR-0005): swapping NATS for Kafka should touch the relay code, not the payloads.

```json
{
  "id": "01JY...",
  "type": "inventory.hold.created",
  "version": 1,
  "occurred_at": "2026-05-01T10:00:00Z",
  "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
  "producer": "inventory",
  "data": { }
}
```

## Rules

1. `version` is the schema version of `data`, not of the envelope.
2. Consumers ignore unknown fields. Adding a field is a patch; removing or retyping one is a new version.
3. Every consumer deduplicates on `id` — delivery is at-least-once.
4. `trace_id` must survive the outbox relay, or ADR-0009 is broken.

## Events

### catalog

| Type | v | When | Key fields |
|---|---|---|---|
| `catalog.event.published` | 1 | Promoter publishes an event | `event_id`, `on_sale_at`, `sections[]` |
| `catalog.event.updated` | 1 | Material change to a published event | `event_id`, `changed[]` |

### inventory

| Type | v | When | Key fields |
|---|---|---|---|
| `inventory.hold.created` | 1 | Hold acquired | `hold_id`, `event_id`, `section_id`, `quantity`, `expires_at` |
| `inventory.hold.expired` | 1 | TTL sweeper or Redis expiry | `hold_id`, `reason` |
| `inventory.hold.released` | 1 | Buyer cancel or payment failure | `hold_id`, `reason` |
| `inventory.seat.sold` | 1 | Payment confirmed, hold → SOLD | `hold_id`, `seat_ids[]`, `account_id` |

### payments

| Type | v | When | Key fields |
|---|---|---|---|
| `payments.charge.succeeded` | 1 | Charge captured | `charge_id`, `hold_id`, `amount_minor`, `currency` |
| `payments.charge.failed` | 1 | Declined | `charge_id`, `hold_id`, `code` |
| `payments.refund.issued` | 1 | Refund completed | `refund_id`, `charge_id`, `amount_minor` |

## Subject naming

`<context>.<aggregate>.<event>` — e.g. `inventory.hold.created`. Streams are per context; consumers bind by subject filter.

## Catalog relay and idempotent diagnostic consumer

`services/catalog/events/outbox_relay.py` keeps the envelope above unchanged,
publishes to the `CATALOG_EVENTS` JetStream stream (`catalog.>`), and sets the
outbox UUID as `Nats-Msg-Id`. `fixtures/catalog-event-published-v1.json` is a
non-production contract fixture; producer, event ID, and trace ID are distinct.

`catalog_consumer.py` is the test/replay harness, not a production business
consumer. It uses a named durable pull subscription, explicit ACK, and a
persistent SQLite event-ID ledger. The event claim and its audit effect commit
atomically before ACK; duplicates still ACK but have no second effect. A failed
ACK therefore permits redelivery without duplicating the effect. Start it with
a database on persistent storage, for example:

```powershell
python contracts/events/catalog_consumer.py --database "$env:TEMP\catalog-contract-ledger.sqlite3"
```

`--once` leaves after one fetched message. `--replay` deletes **only** the named
diagnostic durable and recreates it from the stream's beginning; the stream is
not purged. Reuse the same durable name to continue from committed ACK progress.
Domain consumers must likewise claim `id` in the same database transaction as
their business effect, rather than relying on the relay's duplicate window.
