# ADR-0007: Fairness and anti-scalping controls

- Status: Accepted
- Date: 2026-05-01

## Context

Songkick's own published claim was that its anti-resale design cut the share of tickets reaching the secondary market to about **1.5%**. That is the only real-world number we have to aim at, and it is worth studying because it was achieved without a resale marketplace, using product design rather than enforcement:

- reseller detection,
- **general admission areas instead of assigned seats**,
- **multiple staged ticket releases** instead of one dump.

That is directly implementable, and unlike most "anti-bot" claims, it is measurable.

Non-goal: we are not building a resale market. Resale is where the legal and fraud surface lives (see Failory's `Sport Draftr`, which died of gambling regulation despite a product people loved).

## Decision

Five controls, each with an owner and a metric.

| # | Control | Where | Metric |
|---|---|---|---|
| 1 | **Purchase limits** per account per event (default 4), enforced atomically | `inventory` (counter per account+event) | `limit_rejections_total` |
| 2 | **Staged releases** — capacity released in waves (e.g. 40% / 35% / 25%) instead of one dump | `inventory` + `catalog` schedule | sold per wave, wave completion time |
| 3 | **GA by default** — assigned seats are a per-event opt-in, not the default | `catalog` seat-map model | assigned vs GA events ratio |
| 4 | **Non-enumerable artifact IDs** — tickets and holds use UUIDv7/ULID, never sequential, and unpublished events return `404` not `403` | `catalog`, `inventory` | enumeration attempts blocked |
| 5 | **Velocity signals**, not device fingerprinting — per-account and per-payment-instrument velocity, flagged to a human queue | `edge` + `payments` | `fraud_flags_total`, false-positive rate |

Deliberately **not** doing: browser fingerprinting, CAPTCHA walls, phone verification. They add friction to honest buyers, raise privacy problems, and in a portfolio project they mostly demonstrate that you can integrate a vendor SDK.

**The headline metric: secondary leakage rate.** Since we have no resale feed, define it as `tickets resold or transferred within 24h of purchase / tickets sold`. Any transfer is suspicious by default; we log it and count it. Report the number even if it is embarrassing.

## Consequences

**Easier:** fairness claims become testable; every control maps to one metric.

**Harder:** staged releases complicate the inventory model (capacity is now time-gated), and per-account counters need the same atomicity treatment as seats.

**Committed to:** publishing the leakage rate in the load-test report, including the case where a simulated bot succeeds.

## Evidence

- Simulated bot farm (N accounts, 1 payment instrument) obtains no more than the honest-client baseline.
- Staged release spreads sales across waves: no single wave sells more than its allocation.
- Leakage rate reported for at least three synthetic scenarios: honest, scripted, and mixed.

## References

- Vulture (May 2017), on Songkick's 1.5% secondary-market share
- Failory, `sport-draftr` (legal failure despite product love)
- ADR-0006 (admission control), ADR-0008 (security)
