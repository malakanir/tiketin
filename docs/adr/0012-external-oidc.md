# ADR-0012: External OIDC, browser PKCE and operator MFA

- Status: accepted; implemented with local protocol/service fixtures, not connected to a hosted provider.
- Date: 2026-12-26

## Context
The development credential exchange intentionally has no password or MFA. It must not become a production operator identity mechanism accidentally. In OIDC mode, a browser's pseudonym cannot determine the owner of an admission, hold, or charge.

## Decision
- `PAYMENTS_IDENTITY_MODE=development` preserves the existing local tokens and opt-in buyer pseudonym bootstrap.
- `PAYMENTS_IDENTITY_MODE=oidc` uses ASP.NET Core's standard JWT bearer middleware. Issuer, audience, asymmetric signing key, `exp` and signature are checked before account authorization. Payments does not implement its own RSA signature verification.
- Production discovery/JWKS requires HTTPS. Static JWKS is accepted only by the clearly named `Oidc:TestFixture` used by the isolated test.
- An external token's `sub` resolves an existing payments account. Disabled state remains a database check. Its sole `role`, and optional `promoter_id`, must equal the provisioned account. `iat` and `exp` must have a positive lifetime not exceeding 15 minutes.
- Admin and promoter tokens require MFA in `amr` (`mfa`, `otp`, `totp`, `webauthn` by default) or an explicitly configured `acr` match. Password alone is insufficient. Configure the IdP's actual assurance values, not a magic password or a header.
- In OIDC mode, anonymous `/auth/token`, `/auth/refresh`, `/internal/buyer-token`, and shared-key admin bypass are unavailable. The development HMAC token is not an OIDC substitute.
- The development-only buyer-token internal endpoint uses `PAYMENTS_ADMIN_KEY`, separate from the anomaly-event integration key.

### Browser identity
- The opt-in React OIDC mode uses `oidc-client-ts` for Authorization Code + S256 PKCE, with per-attempt state and nonce. It does not use implicit flow, a public-client secret, refresh tokens, or automatic silent renewal.
- Access/ID tokens live in UserManager's in-memory store, not localStorage or sessionStorage. Transient authorization state, its nonce, and PKCE verifier are in sessionStorage. A page reload or local logout requires a new provider login; there is no fallback to self-selected development identity.
- `VITE_IDENTITY_MODE=oidc`, `VITE_OIDC_AUTHORITY`, `VITE_OIDC_CLIENT_ID`, and `VITE_OIDC_SCOPES` are public runtime settings. HTTPS is required for both the provider and application callback except for the explicitly enabled loopback fixture. End-session provider logout is a separate deployment concern.
- The provider must return the matching ID-token `nonce`. The installed `oidc-client-ts` validates ID-token attributes, but does not locally fetch JWKS or validate the JWS signature. Its trust decision for this flow rests on HTTPS discovery and Authorization Code + PKCE exchange. Payments independently verifies the access-token signature and claims before each API authorization; this distinction is not obscured by ad-hoc browser cryptography.
- The UI derives its account from the token-endpoint session, does not auto-resume a purchase after redirects, and discards a hold from UI state if local identity changes or clears.

### Admission and ownership
- During OIDC admission, edge forwards only the external bearer to payments. `POST /payments/identity/admissions` validates it and returns the existing account subject needed to bind admission. An `X-Account-Id` supplied to edge cannot assert an external identity.
- Payments authenticates an inventory payment-context query and verifies the external subject owns the hold and the requested amount matches its authoritative quantity/price. A per-hold advisory transaction lock prevents a second new charge with another idempotency key. Replaying the same key/payload returns its original stored result before hold-state validation.
- `INVENTORY_CHARGE_KEY` is a payments-to-inventory credential, distinct from OIDC tokens, anomaly-event credentials, and development admin/bootstrap keys. OIDC deployment requires 32+ characters and a non-default value; the explicit local OIDC fixture is the only exception. Development charges keep their pre-existing flow.

### Account provisioning
Provision the matching account/role/promoter initially out-of-band under the deployment's administrator procedure, then use MFA-authenticated admin APIs. The fixture provisions development accounts before enabling OIDC. This work does not invent a production recovery bootstrap or public operator-registration UI.

## Configuration
| Environment | Meaning |
|---|---|
| `PAYMENTS_IDENTITY_MODE` | `development` (default locally) or `oidc` |
| `Oidc__Issuer`, `Oidc__Audience` | Exact trusted token issuer and payments audience |
| `Oidc__Authority` | HTTPS OIDC issuer base used for discovery; defaults to issuer |
| `Oidc__MetadataAddress` | Optional explicit HTTPS discovery document URL |
| `Oidc__MfaMethods` | Accepted `amr` values, comma-separated |
| `Oidc__MfaAcrValues` | Optional provider-specific `acr` alternatives |
| `Oidc__TestFixture`, `Oidc__SigningKeysJson` | Test-only static JWKS; **do not enable for deployment** |
| `VITE_IDENTITY_MODE` | Browser identity mode; independent of payments' setting and must be coordinated in deployment |
| `VITE_OIDC_AUTHORITY`, `VITE_OIDC_CLIENT_ID`, `VITE_OIDC_SCOPES` | Public browser OIDC client settings |
| `OIDC_TEST_FIXTURE` | Loopback HTTP exception; testing only, never a production HTTPS bypass |
| `INVENTORY_CHARGE_KEY` | Separate internal payments-to-inventory credential |

The provider issues short-lived access tokens carrying `sub`, `role`, `iat`, `exp`, `amr`/`acr`, and `promoter_id` for promoters. The browser's OIDC scopes must be coordinated with those claims. Internal service endpoints are not public ingress routes; authenticate them with a service mesh or network policy appropriate to the deployment as defense in depth.

## Limits and consequences
- External OIDC automatic discovery/JWKS rotation depends on standard middleware. The static-JWKS service fixture proves signature and policy behavior, not a particular hosted provider's discovery setup. Browser unit tests exercise real discovery/JWKS/token exchange against an ephemeral local RSA mock.
- Instant external logout/revocation/introspection is not implemented. Token lifetime is capped at 15 minutes and database-disabled accounts are denied immediately.
- Existing development `X-Account-Id` anomaly attribution is unchanged and is not a trustworthy OIDC identity signal.
- Inventory ownership validation is distinct from inventory confirmation after a successful charge. This change does not redesign the existing distributed-charge saga.
- Production IdP enrollment/discovery/key-rotation verification, real out-of-band provisioning, provider/session logout, public egress policies, and operational secret management remain deployment work.

## Verification
Run `node security/verify-oidc.mjs`; the harness provisions local fixtures before changing modes, runs the service OIDC checks, and restores payments, edge, and inventory to development mode. Run `npm test` and `npm run build` in `apps/web`; tests use real `oidc-client-ts` protocol processing against a local mock, never a hosted provider or stored browser token. See `security/README.md` for scope and the separate development regression suites.
