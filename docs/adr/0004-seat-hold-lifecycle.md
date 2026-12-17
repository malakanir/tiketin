# ADR-0004: Seat hold lifecycle and expiry

- Status: Accepted
- Date: 2026-05-01
- Depends on: ADR-0003

## Context

A buyer selects a seat, then pays. Payment takes seconds to minutes and can fail. During that window the seat must be unavailable to others, but it also must not be lost forever if the buyer closes the tab.

The real-world bug this prevents: a hold with no expiry, or an expiry that only runs in-process. Both leave seats permanently locked and sellable inventory silently shrinks. On an on-sale, that shows up as "sold out" with empty seats on the map.

## Decision

A hold is an explicit state machine, not a boolean.

```
AVAILABLE --acquire--> HELD --confirm--> SOLD
                         |
                         |--expire / cancel--> EXPIRED --> AVAILABLE
                         |--payment failed--> RELEASED --> AVAILABLE
```

Rules:

1. **TTL is 600 s**, defined once in `.env` (`HOLD_TTL_SECONDS`) and passed to Redis as the key TTL. The ledger stores `expires_at = now() + ttl` for auditability. The two must never be configured independently.
2. **Expiry is enforced in two places.** Redis TTL frees capacity automatically; a sweeper job flips ledger rows `HELD → EXPIRED` where `expires_at < now()`. Belt and braces because both can fail independently.
3. **Idempotency on every mutating endpoint.** `Idempotency-Key` header is required for acquire, confirm, and release. Same key returns the same result, including the error case.
4. **Confirmation is a saga, not a transaction.** `inventory` writes `HELD`, calls `payments`, and on success flips to `SOLD` via an outbox event. On failure it compensates to `RELEASED`. There is no distributed transaction.
5. **A hold may be extended once**, by at most 300 s, and only while `HELD`. Never after expiry.
6. **No silent reclamation.** When a hold expires, the buyer gets an explicit `HOLD_EXPIRED` error on their next call, not a mysterious `404`.

## Consequences

**Easier:** abandoned carts self-heal; the seat map can show a countdown that is truthful because it reads the same `expires_at`.

**Harder:** every state transition needs an event and an audit row. The saga has a compensation path that must be tested by killing `payments` mid-flight.

**Committed to:** an outbox table in `inventory`, and `seat_hold_events` as an append-only audit log.

## Evidence

- Chaos test: kill `payments` between `HELD` and confirm → after TTL, capacity returns to exactly pre-hold value.
- Property test: for a random sequence of acquire/confirm/expire/release, `sum(capacity consumed) == sold + held` at every step.
- Metric `holds_expired_total / holds_created_total` — a healthy on-sale should be well under 40%; if it is 90%, the TTL is too short or checkout is broken.

### Recorded run — 2026-12-17

- **Active compensation (rule 4) implemented in `payments`.** After a charge commits, the charge handler calls `inventory` with the same trace context: `POST /holds/{holdId}/confirm` (idempotency key `charge-confirm-{chargeId}`) on success, `POST /holds/{holdId}/release` (`charge-release-{chargeId}`) on decline. Calls retry on transport/5xx up to 3 times; any 2xx/4xx answer is final. Both endpoints are idempotent, so a late confirm after a TTL expiry cannot resurrect an `EXPIRED` hold.
- Verified by `node loadtest/verify-tracing.mjs`: a 402 decline releases the hold before the response returns (ledger `held=0 available=1 sold=0`) and the release span is a child of the payments client span in the same Jaeger trace.
- The TTL sweeper remains the safety net for a `payments` process crash between charge commit and the inventory call (the in-request saga call disappears with the process); a durable outbox-driven compensation relay is not built yet.

## References

- ADR-0003, ADR-0005 (outbox transport)
