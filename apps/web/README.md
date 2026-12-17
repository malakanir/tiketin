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
4. **Keyboard first.** Every flow must be completable without a mouse; see the ADR-0011 evidence list.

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
