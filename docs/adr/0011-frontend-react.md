# ADR-0011: Frontend stack — Vite + React + TypeScript

- Status: Accepted
- Date: 2026-05-01
- Deciders: project owner

## Context

The client is a single buyer-facing SPA plus a thin promoter back-office. Django Admin already covers the back-office (that was the point of choosing Django in ADR-0001), so the React app has exactly one job: take a buyer from "event page" to "seat confirmed" without lying to them.

That flow has unusual requirements compared to a typical CRUD UI:

1. **It must survive a waiting room.** The user may sit in a queue for minutes and then get a 15-second window.
2. **It must not fake success.** Showing a seat as yours before the server says so is the UI equivalent of overselling.
3. **It must be honest about time.** A countdown derived from the buyer's clock is wrong by however much their clock is wrong.
4. **It must not double-charge on retry.** Networks drop; users refresh.
5. **It starts the trace.** The span should begin at the click, not at the gateway.

## Options considered

| # | Option | Pros | Cons |
|---|---|---|---|
| A | Next.js (App Router) | SSR/SEO, file routing, image optimisation | Adds a Node server — a fifth runtime that ADR-0001 did not account for. No SEO need: the flow is authenticated and transactional. |
| B | Vite + React + TypeScript | Fast, SPA-shaped, one static artefact, minimal server surface | No SSR; routing and data fetching are explicit choices |
| C | Vue/Svelte | Equally fine technically | No project reason to pick them; React is the larger hiring surface |
| D | Server-rendered Django templates | Fewest moving parts | Cannot do the waiting-room and countdown interactions well without Sprinkles-of-JS sprawl |

## Decision

**Option B.** Vite 6 + React 19 + TypeScript, TanStack Query for server state, plain CSS (no UI kit), `vite preview`/nginx for the built artefact.

Supporting choices, each with a reason:

- **TanStack Query, not Redux.** Almost all state here is *server* state: availability, hold status. Query gives deduplication, background refetch, and retry semantics for free. A global client store would duplicate it badly.
- **No optimistic UI on acquisition.** Explicitly forbidden. The seat only appears as held after a `201` from `inventory`. If the call fails, the UI says so. This follows from the same principle as ADR-0003's fail-closed rule.
- **Countdown uses a server-time offset.** On hold creation the server returns `serverTime`; the client stores `offset = serverTime - Date.now()` and computes all remaining time from that. Drift is therefore bounded by clock skew at one instant, not by the accuracy of the buyer's clock.
- **Idempotency keys are generated client-side and kept across retries.** A retry reuses the same key; a new purchase attempt gets a new one.
- **The browser emits `traceparent`.** A random trace/span ID is generated per user action, so the Jaeger trace begins at the click instead of at `edge`.
- **General admission only in v1.** No SVG seat map. It is the single most expensive thing to build in this domain and the least instructive (see ADR-0007: GA is also the better anti-scalping design).

## Consequences

**Easier:** one static bundle, no Node runtime in production, and the UI's honesty rules are enforceable in code review ("no optimistic updates on holds").

**Harder:** all routing and data-fetch are hand-wired; no SSR means the first paint is a skeleton, which matters on the waiting-room page.

**Committed to:** accessibility from the start — the waiting room and the countdown must be usable by keyboard and announced by screen readers. Ticketing UIs routinely fail this, and it is cheap to get right early.

## Evidence

- Countdown drift versus the server's `expiresAt`: measured at < 1 s after simulating a client clock offset of ±5 minutes.
- Playwright test: a hold left to expire shows `HOLD_EXPIRED` and returns the seats to availability, with no state where the UI shows "yours" for a released seat.
- A retry after a dropped connection produces exactly one charge (verified in the `payments` ledger).
- Keyboard-only run-through of the full purchase path, recorded in the README.

## References

- ADR-0001 (runtime choices — why no fifth runtime), ADR-0003, ADR-0004, ADR-0009
