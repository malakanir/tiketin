CREATE TABLE IF NOT EXISTS section_capacity (
    event_id text NOT NULL,
    section_id text NOT NULL,
    capacity integer NOT NULL CHECK (capacity >= 0),
    assigned boolean NOT NULL DEFAULT false,
    sold integer NOT NULL DEFAULT 0,
    held integer NOT NULL DEFAULT 0,
    price_minor bigint NOT NULL DEFAULT 250000,
    PRIMARY KEY (event_id, section_id),
    CONSTRAINT capacity_never_exceeded CHECK (sold + held <= capacity)
);

ALTER TABLE section_capacity ADD COLUMN IF NOT EXISTS assigned boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS holds (
    hold_id uuid PRIMARY KEY,
    event_id text NOT NULL,
    section_id text NOT NULL,
    account_id text NOT NULL,
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 4),
    state text NOT NULL CHECK (state IN ('HELD', 'SOLD', 'RELEASED', 'EXPIRED')),
    expires_at timestamptz NOT NULL,
    extension_count integer NOT NULL DEFAULT 0 CONSTRAINT hold_extension_at_most_once CHECK (extension_count BETWEEN 0 AND 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    idempotency_key text NOT NULL UNIQUE,
    request_hash text NOT NULL,
    trace_id text
);

-- Spring SQL initialization is also the local upgrade path. CREATE TABLE above
-- covers fresh databases; these idempotent statements cover existing volumes.
ALTER TABLE holds ADD COLUMN IF NOT EXISTS extension_count integer NOT NULL DEFAULT 0 CONSTRAINT hold_extension_at_most_once CHECK (extension_count BETWEEN 0 AND 1);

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

DROP INDEX IF EXISTS uq_live_seat;

-- Only live allocations reserve a seat. The composite scope permits the same
-- canonical A-N identifier in different events and sections.
CREATE UNIQUE INDEX IF NOT EXISTS seat_allocation_live_seat_idx
    ON seat_allocation (event_id, section_id, seat_id)
    WHERE state IN ('HELD', 'SOLD');

CREATE TABLE IF NOT EXISTS hold_idempotency (
    idempotency_key text PRIMARY KEY,
    hold_id uuid,
    operation text NOT NULL CHECK (operation IN ('acquire', 'confirm', 'extend', 'release')),
    request_hash text NOT NULL,
    response_status integer NOT NULL,
    response_body text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_hold_idempotency_hold ON hold_idempotency (hold_id);

CREATE TABLE IF NOT EXISTS seat_hold_events (
    id uuid PRIMARY KEY,
    hold_id uuid NOT NULL,
    from_state text NOT NULL CHECK (from_state IN ('AVAILABLE', 'HELD', 'SOLD', 'RELEASED', 'EXPIRED')),
    to_state text NOT NULL CHECK (to_state IN ('HELD', 'SOLD', 'RELEASED', 'EXPIRED')),
    reason text NOT NULL,
    trace_id text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_seat_hold_events_hold ON seat_hold_events (hold_id, occurred_at, id);

CREATE TABLE IF NOT EXISTS outbox_event (
    id uuid PRIMARY KEY,
    type text NOT NULL,
    version integer NOT NULL DEFAULT 1,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    trace_id text,
    producer text NOT NULL DEFAULT 'inventory',
    data jsonb NOT NULL,
    parent_span_id char(16),
    published boolean NOT NULL DEFAULT false
);

ALTER TABLE outbox_event ADD COLUMN IF NOT EXISTS parent_span_id char(16);
