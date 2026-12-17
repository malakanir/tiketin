# ADR-0006: Virtual waiting room and admission control

- Status: Proposed
- Date: 2026-05-01

## Context

At on-sale, 10,000 requests arrive within a few seconds for 700 seats. Even with ADR-0003's Redis fast path, letting all 10,000 through is wasteful: 93% of them will get `SOLD_OUT`, but they still consume edge CPU, TLS handshakes, rate-limit counters, and database connections on the confirm path. Worse, they create a latency spike that makes the *winners* wait too, which is exactly when buyers abandon.

The naive fixes are unfair:

- Pure rate limiting: whoever clicks fastest (or scripts best) wins. Bots win.
- Pure random sampling: buyers who joined early are treated the same as buyers who arrived at the last second.

## Decision

**Admission tokens with staged release, issued by `edge` (Go Fiber).**

1. Every buyer who requests an on-sale event is placed in a **queue band**, not a queue position. Bands are time-based (e.g. `band = floor(seconds_since_open / 30)`), so we never need a global ordered list.
2. `edge` issues a short-lived **signed admission token**: `HMAC-SHA256({event_id, account_id, band, exp})`, `exp = 300 s`. Signing means the token cannot be forged or shared cheaply.
3. Only a token-holder may call the acquisition endpoint. Requests without a valid, unexpired token get `429` with a `Retry-After` and a queue-status URL.
4. Band release rate is tuned to capacity: roughly `seats / expected_conversion` per band, released evenly across the band window.
5. **Within a band, order is random, not first-come.** This is the fairness decision: it removes the advantage of millisecond-level scripting without punishing early arrival, because earlier arrival buys you an earlier band.

Consistency note: `edge` never touches inventory state. It only decides *who is allowed to ask*. The actual answer still comes from ADR-0003.

## Alternatives considered

| # | Option | Why rejected |
|---|---|---|
| A | No admission control | 10k thundering herd for 700 seats; p99 for winners suffers |
| B | Nginx `limit_req` only | Per-IP limits are trivially bypassed by distributed bots |
| C | True FIFO queue with global position | Needs a global counter, which is a hot key and a single point of failure; and millisecond FCFS favours scripts |
| D | Lottery / ballot, then sale only to winners | Fair and bot-resistant, but destroys the "buy it now" expectation and needs identity strength we do not have |

## Consequences

**Easier:** load sheds gracefully; the winning 700 get a fast experience; fairness is explainable in one sentence.

**Harder:** a second stateful component early in the request path; clock skew matters for band calculation; tokens must be revocable if the secret rotates mid-sale.

**Committed to:** `edge` as the only issuer of tokens, and the secret rotated between events, not during one.

## Evidence

- With admission control, p99 for buyers who *hold a token* should improve materially versus the no-token baseline measured in the load test.
- 429 rate should be high (that is the point) while 5xx stays under 0.1%.
- Bot simulation: a script with 100 parallel connections and no backoff should obtain no more seats than a single honest client — this is the fairness proof, and it must be reported honestly even if it fails.

## References

- ADR-0003, ADR-0007 (anti-scalping), ADR-0010 (load test)
