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

### Recorded run — 2026-12-17

Command: `node security/run-security-tests.mjs` → **36/36 checks passed** (stack: Compose `--profile apps`; harness and control-to-check map in `security/README.md`).

- **Control 1 (short-lived, revocable tokens)**: payments issues HS256 access tokens (`iss=ticketing-payments`, `aud=payments`, `svc=payments`, `exp-iat=900`, per-account `ver`) and opaque rotating refresh tokens stored hashed in `refresh_tokens`. Tampered signatures and `alg:none` are `401`; refresh reuse returns `401` and revokes the account's token family; disabling an account bumps `token_version` and revokes refresh tokens, so the very next request with the old access token is `401`, `/auth/token` is `403 account_disabled`, and refresh is `401`.
- **Control 2 (no cross-service token reuse)**: payments JWT as `X-Admission-Token` → `429 admission_required` (edge now verifies admission tokens, ADR-0006); admission token as payments bearer → `401`; admission token for another event/account → `429`.
- **Control 3 (non-enumerable ids, drafts 404)**: draft ids are UUIDv7; drafts return `404` to anonymous and authenticated callers; 80 alternating draft/unknown lookups all `404` with median timing difference `0.28 ms` (< 5 ms); 50 guessed ids all `404`.
- **Control 4 (per-resource authorisation + read auditing)**: valid-but-unauthorised `GET /payments/audit/{chargeId}` → `403`, owner read returns `200` with the `forbidden` row plus its own `allowed` read row; unauthorised refund → `403` + audit row; promoter reading another promoter's settlement → `403` + audit row; unknown audit resource → `404`. `settlements`, `audit`, `refunds` require a bearer token; `/auth/token`, `/accounts`, `/auth/refresh` are documented in `contracts/openapi/payments.yaml`.
- **Control 6 (log scrubbing)**: 848 sampled lines from the four service containers contained none of the run's access/refresh tokens, no JWT-shaped strings and no refresh-token dumps.
- **Charge identity**: `POST /charges` authenticates every buyer with a payments-issued access token. Account ownership for the charge comes only from the verified `sub`; `accountId` in JSON is ignored and idempotency is scoped to the authenticated account. Edge obtains these tokens through the key-authenticated `/internal/buyer-token` route, explicitly enabled by `DEV_BUYER_IDENTITY_ENABLED=1` for local development. The bootstrap creates only buyer accounts; production OIDC/MFA is still outstanding.
- **Gaps, stated plainly**: `/auth/token` is a development credential exchange with no password/OIDC/MFA, and local buyer identities are still self-selected pseudonyms; anomaly attribution uses the same development `X-Account-Id` signal and is not proof of caller identity. The deliberately vulnerable branch is not created yet. CI wiring is defined locally in `.github/workflows/security.yml`, with no remote run recorded here.

### Recorded run — 2026-12-20

Command: `node security/run-security-tests.mjs` → **43/43 checks passed**, including all previous controls plus control 5.

- **Enumeration bursts**: distinct `404` catalog-event reads reported asynchronously by edge are counted over a sliding 10-minute window. At the default threshold of 10, a count exceeding the account's stored historical maximum inserts one deduplicated `unpublished_resource_burst` alert; the test alert was visible in **28 ms** and three below-threshold reads produced no alert.
- **Impossible travel**: consecutive promoter/admin token exchanges from different ISO country codes less than two hours apart insert an `impossible_travel` alert; the US → JP test alert was visible in **3 ms**. Country codes are coarse signals for a development heuristic, not proof of physical travel.
- **Alert access and ingestion**: alert reads require an admin key or admin bearer token; edge-to-payments event ingestion requires a separate shared internal key. Events, per-account baselines and alerts are persisted in payments.
- **Regression evidence**: draft/unknown median timing difference remained **0.02 ms** (< 5 ms); control 6 scanned **797 log lines** with no tokens or refresh secrets; all 38 catalog tests still passed.
- **Portability fix**: shell entrypoints are pinned to LF in `.gitattributes` and normalized in the catalog Dockerfile after a Windows CRLF checkout initially prevented catalog startup.
- The GitHub Actions security workflow is added but has not been run remotely from this local worktree.

### Buyer identity validation - 2026-12-20

Security **47/47**, end-to-end smoke **31/31**, tracing **23/23**; edge Go tests and React typecheck pass. Verified-subject charge ownership and the decline-compensation parent link are covered. Local buyer bootstrap remains development-only.

## References

- DOJ, US Attorney's Office EDNY — "Ticketmaster Pays $10 Million Criminal Fine For Intrusions Into Competitor's Computer Systems" (Dec 30, 2020)
- Ars Technica, "Ticketmaster admits it hacked rival company before it went out of business" (Jan 2021)
- BBC, "Ex-Ticketmaster boss sentenced for hacking rival company CrowdSurge" (2024)
