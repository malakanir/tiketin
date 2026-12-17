# ADR-0001: Polyglot service split and framework assignment

- Status: Accepted
- Date: 2026-05-01
- Deciders: project owner

## Context

The goal is to learn distributed-systems engineering across four runtimes (Django, Spring Boot, ASP.NET Core, Go Fiber) and to end up with a portfolio artefact that survives technical interview scrutiny.

That goal has a trap. "Use four frameworks" is a résumé target, not an architecture. If every service is a CRUD app over the same shape of data, the polyglot choice is decoration, and the project becomes four copies of one tutorial. An interviewer will ask "why Go for this service and not Django?" and there will be no answer.

So the split must be justified by **differences that actually exist in the domain**: different consistency requirements, different traffic profiles, different failure modes.

Ticketing provides those differences honestly:

- Catalog traffic is read-heavy, cacheable, and tolerant of staleness by minutes.
- Inventory traffic is bursty (a 3-second stampede at on-sale) and *intolerant* of being wrong by one row.
- Payments traffic is low-volume, non-idempotent by nature, and must be perfectly auditable.
- The edge sees every request and must shed load without touching a database.

Four profiles, four justifications.

## Options considered

| # | Option | Pros | Cons |
|---|---|---|---|
| A | Single monolith in one stack | Fastest to build, no distributed-systems learning | Fails the stated learning goal |
| B | Four services, four stacks, split by "layers" (api / logic / data) | Looks microservicey | Splitting by layer is the classic anti-pattern: every change touches every service |
| C | Four services, four stacks, split by **bounded context** | Boundaries map to real ownership; frameworks match traffic profile | More infrastructure work; harder local debugging |
| D | Modular monolith first, extract later | Best engineering advice in general | No polyglot learning; extraction is the hard part and would be deferred forever |

## Decision

**Option C.** Split by bounded context, and assign each context the runtime whose strengths match its traffic and consistency profile:

| Service | Stack | Why this runtime |
|---|---|---|
| `catalog` | Django 5 + DRF | Content-heavy domain, many small admin screens, heavy relational reporting. Django Admin gives promoters a real back-office in days, not weeks. Read-heavy and cacheable, so Python's runtime cost is irrelevant here. |
| `inventory` | Spring Boot 3 | The only service that needs strict transactional reasoning: hold → reserve → sell, compensation on failure, isolation levels, locking. Spring's transaction tooling, `@Transactional` semantics, and mature JPA/Postgres support are the strongest fit. |
| `payments` | ASP.NET Core 8 | Money. .NET has the most mature libraries for signing, encryption, decimal-safe money types, background job scheduling (Hangfire), and a typed HTTP client. Also the natural place for the identity/KYC boundary. |
| `edge` | Go 1.23 + Fiber | Admission control and WebSockets. Needs 10k+ concurrent connections, sub-millisecond routing, and cheap goroutines per connection. This is the only service where the language runtime is a measurable constraint — which makes it the only honest reason to add Go at all. |

## Consequences

**Easier:** each service can be reasoned about in isolation; failures are contained; the framework choice becomes a talking point with a real answer.

**Harder:** local development now needs Compose plus a way to follow a request across four processes; every cross-service call needs a contract; no ORM spans a transaction, so all consistency becomes saga-based.

**Committed to:** contract-first API design, an outbox pattern, and trace propagation from day one. Retrofitting any of those later would mean rewriting the boundaries.

## Evidence

The split is justified if, for each service, we can answer "what would break if this were in a different runtime?" with a number:

- `edge`: measured concurrency and p99 hold at 10k VUs with a Go service; record what a Django equivalent does under the same load in the load-test report.
- `inventory`: record lock-wait time and p99 during the stampede. If it is indistinguishable from the edge, the separation was unnecessary.
- `payments`: record idempotency-key collision handling under retry storms.

If all three numbers turn out identical, this ADR should be superseded by a modular-monolith ADR, and that would be a fine outcome to write up.

### Recorded evidence — 2026-12-16

Full report: [`loadtest/reports/2026-12-16-summary.md`](../../loadtest/reports/2026-12-16-summary.md). Hardware: Windows 11, AMD Ryzen 5 PRO 5675U (6c/12t), 14.8 GB RAM, Docker Desktop Linux containers; raw k6 JSON and logs in `loadtest/reports/`.

- **edge @ 10k VUs:** stampede against a 500-seat event completed with 500 holds, 49,951 sold-out 409s, 0 errors and zero oversell (`capacity=500, held=500`, 500 allocations). Acquire p99 was 16.78 s, which misses the ADR-0010 target of 800 ms on this laptop. Admission-only at 10k VUs: edge 8,035 req/s (p95 840 ms, p99 1.32 s) vs Django 6.1.4 + gunicorn 4 workers 6,123 req/s (p95 515 ms, p99 765 ms), both 0% errors; ordering was unstable across runs (previous run: edge 7,937 req/s p95 840 ms, Django 6,843 req/s p95 966 ms). The benchmark is client/laptop-bound and does not by itself prove a runtime gap for admission.
- **inventory lock-wait during stampede:** 75 samples of `pg_stat_activity` showed lock waiters in 3 samples, up to 18 concurrent waiters, max observed wait 1.66 s (earlier run 2.91 s). Inventory is a distinct transactional bottleneck, not indistinguishable from edge.
- **payments retry storm:** 200 VUs, 50 idempotency keys, 14,871 requests: 0 errors, p95 893 ms; 50 keys produced exactly 50 charges, 50 idempotency rows, 50 audit rows and 50 outbox events. Two defects found and fixed: concurrent same-key inserts now serialize on `pg_advisory_xact_lock`, and the Npgsql pool is capped at 40 to stay under Postgres `max_connections`.

## References

- Failory, "44 Failed Marketplace Startups" (Songkick's context: inventory access, not code) — https://www.failory.com/startups/marketplace-failures
- DOJ press release, Ticketmaster DPA, Dec 2020
