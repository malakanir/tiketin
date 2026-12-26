# ADR implementation publication status

This tree is published for review at the user's request to stop the current implementation and publish the existing work. It is **not a completed ADR implementation or a production release**. No production deployment has been performed.

## Validation completed locally

- Browser: `npm.cmd run test:browser`: **6 passed**, including dropped-charge response retry with one idempotency key. Unit tests: **3 passed**; TypeScript typecheck and production build passed.
- Inventory lifecycle: `InventoryLifecycleIntegrationTest`: **13 passed**; AdmissionTokenTest: **2 passed**. ChargeAuthorizationTest passed in the same Maven invocation.
- Inventory `SeatAllocatorTest`: **2 passed**. Production Inventory Docker image build succeeded.
- Inventory `InventoryAssignedSeatingIntegrationTest` is not yet green. Its concurrent race has demonstrated one `201` and five `409` responses on the test's capacity of one, and `A-01` was rejected with `400`. The latest suite reached a Redis initialization timeout after **500 ms** in the second test fixture; the corrected idempotency-replay and canonical-duplicate fixtures still need a successful complete run. Other earlier runs exposed test fixture errors, not evidence of successful complete assigned-seat validation.
- Edge: all Go tests and Linux/CGo race tests for admission, buyer, and telemetry passed; `go vet ./...` passed. Production Edge Docker image build succeeded.
- Catalog outbox relay: **7 passed**; catalog event consumer: **6 passed**.
- Payments image built after pinning OpenTelemetry packages to **1.16.0**.
- Compose rendering and `git diff --check` passed. A scan for common credential signatures found no matches; this is not a complete security audit.
- Collector **0.140.0** was running locally with OTLP input and a Prometheus exporter on port 8889. This alone is not evidence of complete agent-to-collector metric and trace delivery from all four services.

## Outstanding work and acceptance boundaries

- Complete assigned-seat integration validation and the durable payment-process crash/restart test for both confirmed and declined charges; prove no duplicate charge and exact inventory reconciliation.
- Exercise agent → OTLP Collector → Prometheus/Jaeger with all four services, complete admission-hold-charge-sold trace parentage, and required RED/domain metrics.
- Run the full ADR-0010 acceptance suite, including 9,500 successful GA purchases, 200 assigned-seat purchases, zero oversell/foreground write errors/admission failures, and p99 <= 800 ms. The new load harness has not been run at this scale. Existing laptop measurements did not meet p99 <= 800 ms and must not be reported as passing.
- Hosted OIDC, production HTTPS, token refresh/logout/key rotation, external identity-provider operation, reservation-provider integration, performance infrastructure, migration rehearsal, and v2 behavior remain outside this local evidence.

See the more focused lifecycle and browser evidence documents for their exact scope. Their separate successful test runs do not supersede the unresolved assigned-seat and end-to-end acceptance checks listed here.
