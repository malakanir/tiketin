# React client — buyer flow

Scope, deliberately narrow: **event → section → waiting room → hold → checkout**. The promoter back-office is Django Admin, not a second app (ADR-0011).

## Run

```bash
npm install
npm run dev        # http://localhost:5173, proxies /api → edge on :8000
```

If the edge service is not running yet, the app renders empty states and a "Could not load events" error. That is expected.

## What is real and what is stubbed

| Piece | State |
|---|---|
| Server-state fetching, polling, retries | real (TanStack Query) |
| Server-corrected countdown | real (`useCountdown`, ADR-0011) |
| Idempotency keys on hold + charge | real |
| `traceparent` generated in the browser | real |
| Payment provider | **stub** — no card is ever charged |
| Auth | **stub** — a UUID in `localStorage` stands in for an account |
| Seat map | intentionally absent; GA only (ADR-0007) |

## Rules for contributors

1. **No optimistic updates on seat acquisition.** A seat appears held only after a `201`. Do not add `onMutate` caching here; it would mean showing inventory you do not own, which is the UI form of overselling.
2. **Never compute a deadline from `Date.now()` alone.** Always use the server `serverTime` offset.
3. **Reuse the idempotency key on retry.** A new key means a second hold or a second charge.
4. **Keyboard first.** Every flow must be completable without a mouse. The Playwright regression suite uses `Tab`, `Enter`, `Space`, and arrow keys only.

## Real-browser regression tests

```bash
npm install
npx playwright install chromium
npm run test:browser
```

The suite starts an isolated Vite server on `127.0.0.1:4173` and stops it after the run. It executes the production React application in real headless Chromium; no production test hooks or alternate components are used. Playwright's test-runner clock injects client skew and advances time without waiting ten real minutes.

`/api` responses come from the deterministic network fixture in `test/browser/purchase-api.ts`. Its keyed ledger makes a changed payment retry key create a second charge, so the de-duplication test has a meaningful failure mode. The expiry fixture models seat availability and distinguishes `HELD`, `EXPIRED`, and `SOLD`.

This is **local UI evidence only**. It does not exercise real catalog, admission, inventory, or payments services, a real payment provider, hosted OIDC, HTTPS deployment, or production infrastructure. In particular, it does not replace external Authorization Code + PKCE/provider validation or a real payments-ledger integration test. The unmocked OIDC protocol tests remain in `npm test`.

See the [recorded ADR-0011 local evidence](../../docs/evidence/adr-0011-browser.md) for the verified measurements, commands, and limitations.

## Files

```
src/
├── api/
│   ├── client.ts      # fetch wrapper: traceparent, typed errors, Retry-After
│   └── hooks.ts       # TanStack Query hooks for events, admission, holds
├── components/
│   ├── SectionPicker.tsx
│   ├── WaitingRoom.tsx
│   ├── HoldTimer.tsx
│   └── Checkout.tsx
├── lib/
│   ├── time.ts        # server-offset countdown
│   └── trace.ts       # W3C traceparent
├── types/api.ts       # mirrors contracts/openapi/*.yaml
├── App.tsx            # phase machine: browse → waiting → holding → paid
└── main.tsx
```

`types/api.ts` is hand-written. When the OpenAPI specs change, either regenerate it or update it in the same commit — a drift test is on the TODO list.
