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
| `inventory.hold.extended` | 1 | Unexpired HELD hold extended once by 300 seconds | `hold_id`, `event_id`, `section_id`, `previous_expires_at`, `expires_at`, `extension_seconds` |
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
