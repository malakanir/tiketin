# catalog — Django 5+/6, DRF

Read-heavy, cacheable bounded context: events, artists, venues, sections, seats, plus the promoter back-office.

**Status:** implemented. 38 tests passing (`manage.py test`).

## Run

```powershell
python -m venv .venv
.\.venv\Scripts\pip install -r requirements.txt
.\.venv\Scripts\python manage.py migrate
.\.venv\Scripts\python manage.py seed_demo
.\.venv\Scripts\python manage.py runserver 8001
```

*SQLite by default, so the service runs without Docker. Set `DATABASE_URL` for Postgres:*

```powershell
$env:DATABASE_URL = "postgres://sro:sro@localhost:5432/catalog"
```

Admin: <http://localhost:8001/admin/> (create a superuser with `createsuperuser`).

## API

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/events` | none | Published only. Drafts are absent, not forbidden. |
| GET | `/events/{id}` | none | Drafts return **404**, identical to an unknown id. |
| POST | `/promoter/events` | `X-Promoter-Key` | Creates a `DRAFT` with sections. |
| POST | `/promoter/events/{id}/publish` | `X-Promoter-Key` | `202` + state; `409` on an invalid transition. |
| GET | `/health/live`, `/health/ready` | none | Readiness checks the database. |

Field names are camelCase to match `contracts/openapi/catalog.yaml`, which is the source of truth for the frontend.

## Design notes

- **Drafts are invisible.** `Event.objects.public()` excludes them at the queryset level, so a draft and a nonexistent id produce byte-identical 404s. A `403` would confirm the event exists (ADR-0008, control 3).
- **Publishing is atomic with its event.** `publish_event()` wraps the state change and the outbox insert in one transaction. If the transition is invalid, neither is written.
- **Transitions are validated in the model, not the view.** `InvalidTransition` is the domain's vocabulary; the view only maps it to `409`.
- **UUIDv7 primary keys.** Time-ordered for index locality, non-enumerable for security. Tests assert monotonicity.
- **Trace IDs are adopted, not generated.** If the caller sends `traceparent`, we reuse its trace-id, put it in the log lines, the response header `X-Trace-Id`, and the outbox envelope.
- **Error envelope is uniform:** `{code, message, traceId}` for every failure, including 404 and 409.

## Outbox

Publishing writes a `catalog.event.published` row. Relay it:

```powershell
.\.venv\Scripts\python manage.py relay_outbox        # drains pending rows
```

With real JetStream configured, `relay_outbox` creates/binds `CATALOG_EVENTS`
(`catalog.>`), awaits each PubAck, then marks only that row published. It uses a
bounded reconnect policy. With `NATS_URL` unset it fails and leaves every row
pending; there is deliberately no log-and-discard shortcut. Use `--follow` for a
continuous supervised relay that catches up after an outage, or schedule the
default one-batch command. See `docs/adr/0015-outbox-relay.md` for configuration
and tested crash/retry semantics.

## Known stubs

| Thing | Why it is a stub |
|---|---|
| Promoter auth | A shared key from `PROMOTER_API_KEY`. Real identity, short-lived tokens and revocation belong to `payments` (ADR-0008, control 1). |
| Rate limiting | Belongs at the edge (ADR-0006). |
| `catalog.event.updated` | Enqueued nowhere yet; section edits do not emit events. |
| Caching | No ETag/`Cache-Control` yet. The domain is cacheable, so this is worth adding once the edge exists. |
| Ownership | Every promoter key can see every event. There is one tenant, by design, for now. |
