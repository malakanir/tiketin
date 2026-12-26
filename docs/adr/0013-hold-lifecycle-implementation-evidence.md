# ADR-0013: Hold lifecycle implementation evidence

- Status: Accepted; supplements ADR-0004 without changing its decisions or history
- Date: 2026-12-27

## Context

ADR-0004 requires a single extension of at most 300 seconds, idempotent mutations, explicit expiry errors, and an event and audit row for every transition. The inventory implementation had acquire/confirm/release/expiry behavior but no extension operation or `seat_hold_events` audit log. Confirm and release accepted repeated requests but did not preserve the original mutation response for an idempotency key.

This ADR records the implementation choices and local verification for that gap. It does not claim a hosted deployment, production migration, load-test result, or completion of ADR-0004's payment-process crash chaos test.

## Decision

- Add `POST /holds/{holdId}/extend` with required `Idempotency-Key`. An unexpired `HELD` hold is extended by exactly 300 seconds once. A second distinct extension receives `409 already_extended`; an expired hold receives `410 hold_expired`; a sold or released hold receives `409 invalid_state`. Confirm, release, and extend all reject expired holds with `410 hold_expired`.
- Serialize extension on the hold's Postgres row lock. Persist `extension_count`, constrain it to 0 or 1, and update the hold and all live allocation expiry timestamps from the old absolute expiry (not from request time). Capacity counters do not change during extension.
- Extend Redis in a Lua operation which verifies the stored hold id and uses `PEXPIRE` for the remaining time to the new absolute expiry. An absent Redis hold cannot be recreated. A cache failure rolls back the database transaction and returns `503`; the database sweeper remains authoritative for expired ledger rows.
- Store acquire/confirm/extend/release idempotency records with operation, request hash, HTTP status, and original response body. Repeating the same key and operation returns that stored response without another transition, audit row, outbox event, or Redis capacity credit. Reusing the key for another operation or payload returns `409 idempotency_conflict`. Request validation and admission checks remain unchanged; legacy acquire rows retain their original request-hash compatibility behavior.
- Write `seat_hold_events` and its outbox event in the same Postgres transaction as `AVAILABLE → HELD`, `HELD → HELD` extension, `HELD → SOLD`, `HELD → RELEASED`, and `HELD → EXPIRED`. Development seed resets retain audit history. Terminal-state no-ops and idempotency replays do not emit false transitions.
- Add the additive `inventory.hold.extended` v1 event and OpenAPI operation. Existing admission-token verification, payment-context service authentication, development identity, and external OIDC contracts are not redesigned.

## Consequences

Postgres row locks serialize only mutations for one hold; acquisition still uses the existing Redis fast path and database constraints. A held row's counter transition is guarded against negative `held`, while the existing database constraint enforces `sold + held <= capacity`.

`hold_idempotency` is durable and needs an operational retention/pruning policy, which this local change does not define. Redis is not transactional with Postgres: if Redis extends a TTL and the subsequent database commit fails, the shorter database expiry and sweeper still bound the ledger hold, so it cannot revive an expired ledger row. Audit rows are append-only in service application behavior, not protected by a separate tamper-proof database role.

## Evidence

### Commands and results

- Dockerized `mvn test-compile` after the final source changes: **BUILD SUCCESS**, 6 production and 3 test source files.
- Final isolated integration command: Dockerized `mvn test` with `INVENTORY_INTEGRATION_TEST=true`, `SPRING_DATASOURCE_URL`/`SPRING_DATASOURCE_USERNAME`/`SPRING_DATASOURCE_PASSWORD`, and `REDIS_URL` targeting dedicated temporary Postgres 16 and Redis 7 containers on a dedicated Docker network. **BUILD SUCCESS: 16 tests, 0 failures, 0 errors, 0 skipped** in 1 min 41 s. This comprises AdmissionTokenTest (2 passed), ChargeAuthorizationTest (1 passed), and InventoryLifecycleIntegrationTest (13 passed, 83.39 s). Failures and compile errors in superseded development runs were resolved before this final run; they are not counted as passes.
- Final OpenAPI parsed with Python/PyYAML; resolved component parameter references and asserted required `Idempotency-Key`, `200`/`409`/`410` responses, and shared `Hold.extensionCount` bounds 0–1: **PASS**.

The integration test class exercises repeatable schema initialization on populated tables, the exact 300-second deadline change and Redis TTL increase, one-extension database constraint, byte-for-byte success/error replay after later transitions, cross-operation and changed-payload key conflicts, concurrent same-key acquire/extension, and two different extension keys racing to exactly one success. It exercises deterministic cached sold-out and cache-unavailable responses. Sixteen concurrent acquisition requests against capacity ten produce ten holds and six sold-out responses; all original responses replay without changing that count. Expired confirm/release/extend return `410` without resurrection; the sweeper reclaims and emits exactly once; success paths preserve capacity-counter invariants and emit one audit/outbox event per actual acquire/extend/confirm/release/expire transition.

### Validation boundaries

No shared Compose stack was rebuilt or used for the isolated integration tests. Full-stack smoke, external-OIDC browser/provider behavior, hosted upgrades, long-lived database-volume migration rehearsal, load/oversell acceptance numbers, and payment-process kill compensation remain outside this evidence. No performance or production-success number is inferred from the focused tests.

## References

- ADR-0003 and ADR-0004
- `services/inventory/src/main/java/com/ticketing/inventory/InventoryController.java`
- `services/inventory/src/main/resources/schema.sql`
- `services/inventory/src/test/java/com/ticketing/inventory/InventoryLifecycleIntegrationTest.java`
- `contracts/openapi/inventory.yaml` and `contracts/events/README.md`
