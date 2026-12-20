# Security tests (ADR-0008)

Controls inspired by the public Ticketmaster/DOJ case, tested against the running stack. They are **not** a compliance claim — see `docs/adr/0008-security-controls.md`.

```powershell
# stack running: SEED_DEMO=1 docker compose --profile apps up -d --build
node security/run-security-tests.mjs
```

The suite uses Node 22+ built-ins only. Every check name starts with `security_` so it is visible in the test report. It expects the default Compose credentials (`PAYMENTS_ADMIN_KEY=dev-admin-key`, `PROMOTER_API_KEY=dev-promoter-key`, Postgres user `sro`) and `docker` on PATH.

| Control | What the suite proves |
|---|---|
| 1 — tokens outlive offboarding | Access tokens are HS256 JWTs scoped to `payments` with `exp - iat = 900 s`; tampered signatures and `alg: none` tokens are `401`; refresh tokens rotate and reuse of a rotated token revokes the whole family; disabling an account makes its access token fail on the next call (account state is checked in Postgres, not just `exp`), blocks `/auth/token`, and kills its refresh token. |
| 2 — tokens reused across services | A payments JWT presented as `X-Admission-Token` is rejected by edge (`429 admission_required`); an edge admission token presented as a payments bearer token is `401`; an admission token is rejected for another event or another account. |
| 3 — predictable URLs | Draft events are `404` for anonymous callers and for callers holding a valid token (never `403`); draft ids are UUIDv7; 80 alternating draft/unknown lookups are all `404` with a median timing difference well under 5 ms; guessed ids return only `404`. |
| 4 — internal tool accepting someone else's login | Valid but unauthorised callers get `403` on `GET /payments/audit/{chargeId}`, `POST /payments/refunds` and another promoter's settlement report; the owner, promoter and admin reads leave `allowed`/`forbidden` rows in `audit_log`; unknown audit resources are `404`. Charges require an enabled buyer bearer token, reject staff tokens, use only the verified `sub`, and replay idempotently without `accountId` in the body. |
| 5 — misuse remains undetected | A burst of 10 distinct draft/unknown event reads in a sliding 10-minute window raises `unpublished_resource_burst` when it exceeds that account's previous window maximum; two staff logins from different countries under two hours raise `impossible_travel`. Both appear within 60 seconds at admin-only `GET /payments/security/alerts`; below-threshold activity does not alert. |
| 6 — stolen data leaves quietly | 1000 sampled container log lines (last 250 per service) contain none of the tokens issued during the run, no JWT-shaped strings, and no refresh-token dumps. |

## Implemented surfaces

- `payments` identity: `POST /accounts` (admin), `POST /auth/token` (local credential exchange for a known account id — **no password/OIDC yet**), `POST /auth/refresh`, `POST /accounts/{id}/disable`. Tables: `accounts`, `refresh_tokens`.
- `payments` private reads: `GET /promoters/{promoterId}/settlements` (promoter of that id or admin), `GET /audit/{resourceId}` (admin, owner, or owning promoter), `POST /refunds` (admin or owning promoter). Reads and forbidden attempts write `audit_log`.
- `edge`: hold acquisition requires a valid `X-Admission-Token` bound to the path event and stated account before rate limiting/proxying.
- Anomaly detection: edge asynchronously reports `404` event reads carrying `X-Account-Id` to payments over an internal shared-key endpoint. Payments stores event and alert data and applies the burst and staff-location rules. `GET /payments/security/alerts` accepts `X-Admin-Key` or an admin bearer token. The catalog response and timing are unchanged. `SECURITY_BURST_MIN_RESOURCES` (default 10) and `SECURITY_IMPOSSIBLE_TRAVEL_SECONDS` (default 7200) configure the rules. Country codes are coarse location signals, not GPS or proof of travel.

## Buyer identity

Admission optionally issues a short-lived payments bearer token alongside the inventory admission token. Edge obtains it from the shared-key authenticated `POST /payments/internal/buyer-token` route. `POST /charges` requires buyer role and derives account ownership and idempotency scope from the verified token subject, not the JSON body. The web client sends only `holdId`, `amountMinor`, and `currency`.

Bootstrap is forced only on the local Compose profile by `DEV_BUYER_IDENTITY_ENABLED=1`; it creates local buyer pseudonyms. It is not an OIDC login or a production identity provider.

## Not built yet


- Control 7's deliberately vulnerable branch; the security workflow is defined in `.github/workflows/security.yml`.
- Real operator identity (password/OIDC/MFA) ? `/auth/token` is a dev-only exchange. Buyer bootstrap is local-only pseudonymous identity; anomaly attribution's `X-Account-Id` is only a development signal.
