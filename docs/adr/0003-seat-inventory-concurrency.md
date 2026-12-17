# ADR-0003: Seat inventory concurrency strategy

- Status: Accepted
- Date: 2026-05-01

## Context

This is the decision the whole project exists to demonstrate.

On-sale is a stampede: ~10,000 people hit one event within a few seconds, competing for 500 general-admission seats and 200 assigned seats. The business rule is absolute — **exactly 500 and exactly 200 may be sold**. Not 501. Not 499.

Constraint gates on any solution:

- Correctness is not negotiable. Losing a sale is acceptable; overselling is not.
- Latency budget: p99 under 800 ms for the acquisition endpoint (see ADR-0010).
- Buyers hold a seat for 10 minutes while paying (ADR-0004), so "sold" and "held" both consume capacity.
- Horizontal scaling: `inventory` will run as N replicas, so any in-process lock is disqualified immediately.
- Postgres connection pool is finite (default 20 per replica). A strategy that converts every request into a held transaction will exhaust it in milliseconds.

## Options considered

### A. Pessimistic locking — `SELECT ... FOR UPDATE`

Each request locks the seat row (assigned) or the section row (GA) inside a transaction.

- **Pros:** simplest to reason about; correct by construction; one line of SQL.
- **Cons:** at 10k concurrent requests the lock queue serialises everything. Requests behind the queue hold an open connection while waiting, so the pool saturates and unrelated endpoints start timing out. Throughput collapses, p99 explodes.
- **Would break if:** capacity rows per event exceed a few hundred concurrent waiters.

### B. Optimistic concurrency — version column + retry

Read version, write `WHERE version = :expected`, retry on conflict.

- **Pros:** no locks held; excellent when contention is low.
- **Cons:** contention here is *maximal by design* — everyone wants the same 500 rows. With 10k buyers and 500 units, retry amplification means the last buyer retries thousands of times. Most of the work is wasted, and the retry storm itself becomes the outage.
- **Would break if:** success ratio per attempt drops below ~10%, which it will on an on-sale.

### C. Atomic cache hold — Redis Lua script with TTL

A single Lua script atomically checks capacity, decrements it, and writes a hold record with a TTL. The database records the outcome asynchronously.

- **Pros:** O(1) per request, no transactions, TTL for free, handles the stampede in microseconds.
- **Cons:** Redis is now a second source of truth. If it is flushed or partitioned, the count drifts. A pure-C design will eventually oversell.

### D. Single-writer serialisation — one consumer per section

Requests are appended to a queue partitioned by section; a single worker processes them in order.

- **Pros:** perfect fairness potential; trivially correct; immune to thundering herd.
- **Cons:** adds a hop of latency (queue + worker), a single point of failure per partition, and a lot of moving parts. Throughput is bounded by one worker's loop.

## Decision

**Hybrid C + A: Redis decides, Postgres enforces.**

Two layers, with clearly different jobs:

1. **Fast path (Redis, authoritative for admission).** A single Lua script per seat or per GA section:
   - reads available capacity,
   - if capacity > 0, decrements and writes a hold key `hold:{event}:{seat}` = `{holdId, accountId, expiresAt}` with TTL = 600 s,
   - returns `OK` or `SOLD_OUT`.
   The script is atomic, so no request can slip through a check-then-act gap. This is the admission decision.

2. **Slow path (Postgres, authoritative for truth).** The hold is then persisted to an append-only `seat_allocation` ledger with:
   - `UNIQUE (event_id, seat_id) WHERE state IN ('HELD','SOLD')` — physically prevents two live holds on one seat,
   - `CHECK` on derived section counters so `sold + held <= capacity` cannot be violated even by a buggy worker,
   - an `expires_at` column so expired holds are reclaimable.

   If the ledger rejects the write (duplicate or constraint violation), the Redis hold is released and the buyer receives `409`. **Fail closed**: Postgres is right, Redis is fast, and the slower authority wins.

3. **Reconciliation.** A scheduled worker sweeps expired holds and reconciles Redis counters against the ledger every 30 s. Drift is reported as a metric, not silently repaired.

Why not C alone: a cache is not a ledger. Why not A alone: the lock queue kills the on-sale. Why not B alone: retry storms. Why not D: it is the correct answer for one hot section, so D is kept as a **documented escape hatch** for a single pathological event, not the default.

## Consequences

**Easier:** 10k requests are absorbed by Redis in-memory ops; Postgres sees only winning writes, not the whole stampede.

**Harder:** two sources of truth, so every failure path must be designed. Redis down must mean "refuse the sale", not "trust Postgres and hope". Drift is now a first-class metric.

**Committed to:** a reconciliation job, a drift metric with an alert threshold, and a chaos test that kills Redis mid-sale.

## Evidence

The decision is right if the load test shows, for 10,000 VUs against 500 GA + 200 assigned:

| Metric | Target | Fail if |
|---|---|---|
| Sold (GA / assigned) | exactly 500 / exactly 200 | any other number |
| Oversell incidents | 0 | ≥ 1 |
| Negative inventory | 0 | ≥ 1 |
| p99 acquisition latency | ≤ 800 ms | > 800 ms |
| Postgres connections during peak | ≤ 60% of pool | > 90% |
| Wasted writes (constraint rejections / total) | < 1% | > 5% |

Plus two chaos runs, which must both show zero oversell:

1. Redis killed at T+30 s → system must shed load, not misallocate.
2. `inventory` replica restarted mid-sale → no seat left in an unrecoverable state.

Record the numbers in `loadtest/reports/` and link them here.

## References

- ADR-0004 (hold lifecycle that depends on this), ADR-0010 (acceptance criteria)
