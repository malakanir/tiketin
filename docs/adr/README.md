# Architecture Decision Records

One file per decision. Numbered, immutable. When a decision changes, add a new ADR that **supersedes** the old one — never edit history.

## Rule

> An ADR that cannot cite a number is a wish.

Every ADR must have an **Evidence** section saying how we will know the decision was right, and what number would prove it wrong.

## Template

```markdown
# ADR-XXXX: Title

- Status: Proposed | Accepted | Superseded by ADR-YYYY
- Date: YYYY-MM-DD
- Deciders: <names>

## Context

What forces are at play. Constraints, numbers, deadlines, non-negotiables.

## Options considered

| # | Option | Pros | Cons | Would break if |
|---|--------|------|------|----------------|
| A | ...    | ...  | ...  | ...            |

## Decision

What we chose, stated in one sentence, then the reasoning.

## Consequences

What becomes easier. What becomes harder. What we are now committed to.

## Evidence

The measurement that will confirm or refute this. Target numbers.

## References

Links, source material, prior art.
```

## Index

| ADR | Title | Status |
|---|---|---|
| [0001](0001-polyglot-service-split.md) | Polyglot service split and framework assignment | Accepted |
| [0002](0002-data-ownership.md) | Data ownership: one database per service | Accepted |
| [0003](0003-seat-inventory-concurrency.md) | Seat inventory concurrency strategy | Accepted |
| [0004](0004-seat-hold-lifecycle.md) | Seat hold lifecycle and expiry | Accepted |
| [0005](0005-eventing-transport.md) | Eventing transport (NATS JetStream) | Accepted |
| [0006](0006-admission-control.md) | Virtual waiting room / admission control | Proposed |
| [0007](0007-fairness-anti-scalping.md) | Fairness and anti-scalping controls | Accepted |
| [0008](0008-security-controls.md) | Security controls mapped to the DOJ DPA | Accepted |
| [0009](0009-observability.md) | Observability and trace propagation | Accepted |
| [0010](0010-load-test-acceptance.md) | Load test acceptance criteria | Accepted |
| [0011](0011-frontend-react.md) | Frontend stack: Vite + React + TypeScript | Accepted |
| [0013](0013-hold-lifecycle-implementation-evidence.md) | Hold lifecycle implementation evidence | Accepted; supplements ADR-0004 |
