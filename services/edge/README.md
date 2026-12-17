# edge — Go + Fiber

Minimal edge for local development: admission tokens and proxies to catalog, inventory, and payments.

## Routes

| Route | Behavior |
|---|---|
| `GET /health/live`, `GET /health/ready` | Health checks |
| `GET`/`POST /admission?eventId=...` | Issues a signed admission token (HMAC-SHA256, TTL from `ADMISSION_TOKEN_TTL_SECONDS`, default 300 s). Account is read from `X-Account-Id` (optional, defaults to `anonymous`). |
| `ANY /catalog/*` | Proxies to `CATALOG_URL` with the `/catalog` prefix stripped, preserving method, query, body, headers, and trace context. |
| `POST /inventory/events/:eventId/holds` | Rate-limited in Redis (fixed 1 s window) per account and, when the `X-Payment-Instrument` header is present, per shared payment instrument. Over the limit returns `429 rate_limited` with `Retry-After: 1`; Redis down returns `503`. Then proxied to inventory. |
| `ANY /inventory/*` | Proxies to `INVENTORY_URL` with the `/inventory` prefix stripped. Inventory verifies the `X-Admission-Token` header. |
| `ANY /payments/*` | Proxies to `PAYMENTS_URL` with the `/payments` prefix stripped. |

Environment: `EDGE_ADDR` (default `:8000`), `CATALOG_URL` (default `http://localhost:8001`), `INVENTORY_URL` (default `http://localhost:8002`), `PAYMENTS_URL` (default `http://localhost:8003`), `REDIS_URL` (default `redis://localhost:6379`), `EDGE_RATE_LIMIT_PER_SECOND` (default `1`), `ADMISSION_TOKEN_SECRET`, `ADMISSION_TOKEN_TTL_SECONDS`.

## Deliberately not built yet

- Token verification at the edge (inventory verifies the token today).
- WebSocket availability fan-out.
- JWT validation (real identity belongs to `payments`).

## Run

```bash
go test ./...
ADMISSION_TOKEN_SECRET=dev-only-change-me CATALOG_URL=http://localhost:8012 go run ./cmd/edge
```
