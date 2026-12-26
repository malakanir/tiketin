# ADR-0011 — local real-browser evidence

- Verification date: 2026-12-27
- Base revision: `391a9f6277244c3a9dc34883b7964bb08138e576`
- Scope: the uncommitted ADR browser-evidence web working tree, not a deployed build
- Runtime: Playwright 1.66.1, real headless Chromium 161.0.8219.4, Vite 6.4.6

## Subject and boundaries

The tests run the actual Vite/React application and its existing components. Playwright starts an isolated loopback Vite server on `127.0.0.1:4173` and stops it afterward. Only catalog, admission, inventory, and payment API requests are intercepted. The fixture in `apps/web/test/browser/purchase-api.ts` supplies deterministic responses, an expiring hold, and an idempotency-key-indexed ledger. Its test clock advances alongside Playwright's mocked browser clock; there are no production runtime test hooks or alternate UI components.

This is **local browser evidence against an API mock**, not backend integration or hosted evidence. It does not exercise a real payments provider or payments-service ledger, real inventory/admission services, HTTPS, production infrastructure, or a hosted identity provider. It does not replace hosted Authorization Code + PKCE validation. The existing `oidc-client-ts` local protocol-fixture tests continue to verify code flow, S256 PKCE, state/nonce/expiry checks, and in-memory token storage. No real charge or deployment was made.

## Evidence and assertions

| Case | Observed browser behavior and negative control |
|---|---|
| Client clock -5 minutes | After a controlled 125,000 ms advance, visible remaining time was 475,000 ms and corrected expected time was 474,858 ms: **142 ms drift**, below 1,000 ms. The hold response issued `serverTime` at hold creation, not at initial page load. |
| Client clock +5 minutes | After the same advance, visible remaining time was 475,000 ms and corrected expected time was 474,810 ms: **190 ms drift**, below 1,000 ms. |
| Keyboard-only full path | Event, section, quantity, queue retry, hold, payment, and confirmation were operated with Tab/Enter/Space/arrow keys only. An initial `429`/`Retry-After: 15` produced the waiting room. Two tickets totaling IDR 500,000 reached sold/confirmed state with one fixture-ledger charge. No payment token or hold ID was persisted in local/session storage. |
| Hold expiry | Advancing past the hold deadline removed checkout, countdown, hold identifier, and any confirmed/"yours" state. The live status announced `HOLD_EXPIRED`, and the returned section picker showed `25 of 25 left`. The fixture state was `EXPIRED`, not `SOLD`. |
| Dropped charge response | The fixture committed the first charge and then aborted its response. The browser showed an error and did not claim payment. The retry sent the identical `pay-<holdId>` key. Two HTTP attempts produced **one ledger entry** and one confirmation. The fixture creates another entry if a retry key changes, making this a meaningful negative control. |
| Non-optimistic hold | Holding the inventory response before its `201` left checkout and countdown absent. They appeared only after the server response was released. |

The drift measurements are embedded as `countdown-drift.json` attachments in the Playwright JSON report generated under `apps/web/test-results/` (ignored runtime output). They measure the visible rounded countdown against the corrected expected deadline; they are not estimates.

## Exact verification commands and results

Run from the repository root on Windows PowerShell:

```powershell
Set-Location apps/web
npx.cmd playwright install chromium
npm.cmd run test:browser
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

Final results:

- `npm.cmd run test:browser`: **6 passed** (15.8 s), zero failures.
- `npm.cmd run typecheck`: TypeScript source and test projects passed with no diagnostics.
- `npm.cmd test`: **3 passed**, zero failures, including the existing checkout price and OIDC protocol tests.
- `npm.cmd run build`: succeeded; 87 modules transformed and the production assets were emitted in 6.09 s.

For cross-platform shells, the corresponding commands are `npx playwright install chromium`, `npm run test:browser`, `npm run typecheck`, `npm test`, and `npm run build`.
