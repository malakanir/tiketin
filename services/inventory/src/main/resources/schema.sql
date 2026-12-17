CREATE TABLE IF NOT EXISTS section_capacity (
    event_id text NOT NULL,
    section_id text NOT NULL,
    capacity integer NOT NULL CHECK (capacity >= 0),
    sold integer NOT NULL DEFAULT 0,
    held integer NOT NULL DEFAULT 0,
    price_minor bigint NOT NULL DEFAULT 250000,
    PRIMARY KEY (event_id, section_id),
    CONSTRAINT capacity_never_exceeded CHECK (sold + held <= capacity)
);

CREATE TABLE IF NOT EXISTS holds (
    hold_id uuid PRIMARY KEY,
    event_id text NOT NULL,
    section_id text NOT NULL,
    account_id text NOT NULL,
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 4),
    state text NOT NULL CHECK (state IN ('HELD', 'SOLD', 'RELEASED', 'EXPIRED')),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    idempotency_key text NOT NULL UNIQUE,
    request_hash text NOT NULL,
    trace_id text
);

CREATE TABLE IF NOT EXISTS seat_allocation (
    id bigserial PRIMARY KEY,
    hold_id uuid NOT NULL REFERENCES holds(hold_id),
    event_id text NOT NULL,
    section_id text NOT NULL,
    seat_id text NOT NULL,
    state text NOT NULL CHECK (state IN ('HELD', 'SOLD', 'RELEASED', 'EXPIRED')),
    account_id text NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_live_seat
    ON seat_allocation (event_id, seat_id)
    WHERE state IN ('HELD', 'SOLD');

CREATE TABLE IF NOT EXISTS outbox_event (
    id uuid PRIMARY KEY,
    type text NOT NULL,
    version integer NOT NULL DEFAULT 1,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    trace_id text,
    producer text NOT NULL DEFAULT 'inventory',
    data jsonb NOT NULL,
    published boolean NOT NULL DEFAULT false
);
