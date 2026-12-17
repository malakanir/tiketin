# ADR-0008: Security controls mapped to the DOJ deferred prosecution agreement

- Status: Accepted
- Date: 2026-05-01

## Context

In December 2020 Ticketmaster entered a three-year deferred prosecution agreement with the US Attorney's Office for the Eastern District of New York, resolving five counts — conspiracy to commit computer intrusions, computer intrusion for commercial advantage, computer intrusion in furtherance of fraud, wire fraud conspiracy, and wire fraud — and paid a $10M criminal fine.

The public record describes the method precisely, and it is a list of ordinary engineering failures, not exotic attacks:

- A former employee of the victim company retained **still-valid credentials** after leaving.
- He was hired by a subsidiary of the competitor and passed those credentials on.
- Staff used them to reach an internal analytics tool ("Artist Toolbox").
- They also exploited the victim's **URL generation scheme to view unpublished ticket pages** — i.e. resource identifiers were predictable enough to enumerate.
- The access was demonstrated at an internal summit in front of at least 14 staff, which means it was never detected by monitoring.

Every one of those has a direct control. This ADR is the project's security curriculum, and it is the section a reviewer is least likely to have seen in a portfolio before.

## Decision

Implement the controls below, and **test each one**. A control with no test is a claim, and this ADR exists to avoid claims.

| # | Vector in the public record | Control | Owner | Test |
|---|---|---|---|---|
| 1 | Credentials valid after offboarding | Short-lived tokens (≤15 min), refresh rotation, hard revocation on account disable, and a documented offboarding checklist | `payments` (identity) | Disable an account → all its tokens fail within one refresh cycle |
| 2 | Credentials reused across systems | Per-service scoped tokens; no shared service account with broad grants | all | Privilege test: a `catalog` token must fail against `inventory` |
| 3 | Predictable URLs exposing unpublished resources | UUIDv7/ULID for all public IDs; drafts return `404` (not `403`) to unauthenticated callers; uniform response timing | `catalog`, `inventory` | Enumeration test: 10k sequential IDs yield only 404s, indistinguishable |
| 4 | Internal tool accepting someone else's login | Per-resource authorization, not just authentication; every read of a draft/private object writes an audit row | all | Access a draft with a valid but unauthorised token → `403` + audit row exists |
| 5 | Misuse undetected despite being demonstrated internally | Anomaly rule: alert when an account reads more unpublished resources in 10 min than it has ever read before; alert on impossible-travel for staff accounts | `edge` + `payments` | Inject a scripted enumeration burst → alert fires within 60 s |
| 6 | Stolen data leaves quietly | Egress budget per service; structured logs never contain ticket payloads or credentials | all | Log-scrubbing test: no PII or token appears in 1k sampled log lines |
| 7 | Insider threat | No production data in local dev; synthetic seed data only | infra | Seed script produces no real-looking personal data |

Two framing rules for the README:

1. State that these are **controls inspired by a public case**, not a compliance claim. Do not write "SOC 2", "ISO 27001", or "compliant".
2. Link the DOJ press release next to the table. The credibility comes from the mapping, not from adjectives.

## Consequences

**Easier:** security becomes a testable part of the build instead of a paragraph.

**Harder:** short-lived tokens make local development more annoying (you need a refresh loop in the client), and audit logging on reads adds write volume.

**Committed to:** an `audit_log` table in `payments` and `catalog`, and a test suite section named `security/` that runs in CI.

## Evidence

- All seven tests above pass in CI, named `security_*` so they are visible in the test report.
- The enumeration test reports a measured timing difference between "not found" and "forbidden" of under 5 ms.
- One deliberately vulnerable build is kept in a branch to prove the tests actually catch the failure (a test that never fails has not been shown to work).

## References

- DOJ, US Attorney's Office EDNY — "Ticketmaster Pays $10 Million Criminal Fine For Intrusions Into Competitor's Computer Systems" (Dec 30, 2020)
- Ars Technica, "Ticketmaster admits it hacked rival company before it went out of business" (Jan 2021)
- BBC, "Ex-Ticketmaster boss sentenced for hacking rival company CrowdSurge" (2024)
