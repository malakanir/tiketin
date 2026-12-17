# ADR-0010: Load test acceptance criteria

- Status: Accepted
- Date: 2026-05-01

## Context

"Handles high concurrency" is not a claim, it is a feeling. Without pre-registered thresholds, every result can be narrated as a success afterwards. The numbers must be fixed **before** the first run, in a file that is committed to the repo.

## Decision

The acceptance suite is `loadtest/k6/`, run by `loadtest/run.ps1` (Windows) and `loadtest/run.sh`. Thresholds live in this ADR, not in the script, so changing them requires a superseding ADR.

### Scenario 1 — stampede (the main event)

| Parameter | Value |
|---|---|
| Virtual users | 10,000 |
| Ramp | 0 → 10,000 over 30 s, hold 60 s |
| GA capacity | 500 |
| Assigned capacity | 200 |
| Hold TTL | 600 s |

Pass criteria:

- `sold_ga == 500` exactly, `sold_assigned == 200` exactly
- `oversell_incidents == 0`
- `negative_inventory == 0`
- p99 acquisition latency ≤ 800 ms
- HTTP 5xx rate ≤ 0.1% (429 and 409 are *expected* outcomes and are not errors)
- Postgres connection utilisation ≤ 60% of pool

### Scenario 2 — hold expiry reclamation

- Acquire 200 holds, abandon them, wait TTL + 30 s.
- Capacity must return to exactly its pre-hold value, and the ledger must show 200 `EXPIRED` rows.
- No seat may remain `HELD`.

### Scenario 3 — payment failure compensation

- Kill the `payments` container between `HELD` and confirm at T+20 s.
- Pass: no orphaned holds after TTL, and the trace shows the compensation span.
- Fail: any seat stuck in `HELD` past `expires_at + 60 s`.

### Scenario 4 — Redis loss (fail-closed)

- Kill Redis at T+30 s during a stampede.
- Pass: requests fail with 503, zero oversell, zero negative inventory.
- Fail: system keeps selling from a stale count.

### Scenario 5 — fairness

- One honest client, then a bot fleet of 100 accounts sharing one payment instrument.
- Pass: bot obtains ≤ honest baseline × 1.2.
- This one is allowed to fail, and if it fails we publish the number. A fairness test that never fails proves nothing.

## Reporting

Every run writes `loadtest/reports/<date>-<scenario>.json` plus a markdown summary with the table above filled in. The README links the latest run.

## Consequences

**Easier:** the project has a binary definition of done; regression detection is automatic.

**Harder:** the thresholds are aggressive for a local laptop. If hardware cannot reach them, record the hardware in the report and supersede the ADR with measured-capability numbers rather than quietly lowering them.

## Evidence

This ADR **is** the evidence spec. It is satisfied when `loadtest/reports/` contains at least one passing run for all five scenarios, on documented hardware.

### Recorded runs — 2026-12-16

Report: [`loadtest/reports/2026-12-16-adr0010-scenarios.md`](../../loadtest/reports/2026-12-16-adr0010-scenarios.md).

- Scenario 1 (stampede): zero oversell (`capacity=500, held=500`, 0 errors), but p99 16.78 s misses the 800 ms threshold on the test laptop — see `2026-12-16-summary.md`.
- Scenario 2 (expiry): PASS — 200/200 holds expired, capacity restored.
- Scenario 3 (payment kill): PARTIAL — TTL sweeper left 0 HELD rows and restored capacity; no active compensation saga existed at the time. Active compensation (charge decline → inventory release in the same trace) was added 2026-12-17 and verified by `verify-tracing.mjs`; a crash between charge commit and the inventory call still falls back to the TTL sweeper.
- Scenario 4 (Redis loss): PASS after fixing Lettuce timeout — 380/380 requests returned 503, zero holds created.
- Scenario 5 (fairness): PASS after adding Redis rate limiting in edge (per account and per shared `X-Payment-Instrument`); re-run gave 15 bot holds vs 15 honest holds (1.00×). The first run without limits was 93.7× (FAIL).

## References

- ADR-0003 (the strategy under test), ADR-0004, ADR-0006, ADR-0007
