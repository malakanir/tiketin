"""Diagnostic durable consumer for catalog's versioned event contract.

This is a reproducibility harness, not a new production domain consumer. Its
small audit effect is durable and proves the required at-least-once behavior:
first persist the id and effect atomically, then explicitly acknowledge NATS.
"""

from __future__ import annotations

import argparse
import asyncio
from contextlib import suppress
import json
import logging
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

REQUIRED_FIELDS = {"id", "type", "version", "occurred_at", "trace_id", "producer", "data"}


def validate(value: Any) -> dict:
    if not isinstance(value, dict) or not REQUIRED_FIELDS.issubset(value):
        raise ValueError("event is missing one or more contract envelope fields")
    for key in ("id", "type", "occurred_at", "producer"):
        if not isinstance(value[key], str) or not value[key]:
            raise ValueError(f"{key} must be a non-empty string")
    if not isinstance(value["version"], int) or isinstance(value["version"], bool) or value["version"] < 1:
        raise ValueError("version must be a positive integer")
    if value["trace_id"] is not None and not isinstance(value["trace_id"], str):
        raise ValueError("trace_id must be a string or null")
    if not isinstance(value["data"], dict):
        raise ValueError("data must be an object")
    datetime.fromisoformat(value["occurred_at"].replace("Z", "+00:00"))
    return value


class IdempotentConsumer:
    """Apply an audit effect exactly once per event ID in its durable database."""

    def __init__(self, database: Path | str):
        self.connection = sqlite3.connect(database)
        self.connection.execute(
            """
            CREATE TABLE IF NOT EXISTS catalog_event_effects (
                event_id TEXT PRIMARY KEY,
                event_type TEXT NOT NULL,
                applied_at TEXT NOT NULL
            )
            """
        )
        self.connection.commit()

    def close(self) -> None:
        self.connection.close()

    def applied_ids(self) -> list[str]:
        return [row[0] for row in self.connection.execute(
            "SELECT event_id FROM catalog_event_effects ORDER BY event_id"
        )]

    def apply(self, message: dict) -> bool:
        """Claim the ID and its audit effect in one SQLite transaction.

        A real domain consumer should apply its domain changes and claim the
        same event ID in one database transaction on its own owned database.
        """
        try:
            with self.connection:
                self.connection.execute(
                    "INSERT INTO catalog_event_effects(event_id, event_type, applied_at) VALUES (?, ?, ?)",
                    (message["id"], message["type"], datetime.now(timezone.utc).isoformat()),
                )
        except sqlite3.IntegrityError:
            return False
        return True

    async def handle(self, message) -> bool:
        """Decode, deduplicate/commit, then ACK; NACK invalid/failed input.

        An ACK failure intentionally propagates: JetStream can redeliver the
        committed message and the next delivery sees the existing event ID.
        """
        try:
            event = validate(json.loads(message.data))
            applied = self.apply(event)
        except (ValueError, TypeError, UnicodeDecodeError, json.JSONDecodeError, sqlite3.Error):
            logger.warning("catalog event processing failed; explicit acknowledgement withheld")
            await message.nak()
            return False
        await message.ack()
        return applied


async def consume(args: argparse.Namespace) -> None:
    """Consume through a named durable pull subscription with explicit ACKs."""
    import nats
    from nats.js.api import AckPolicy, ConsumerConfig, DeliverPolicy
    from nats.js.errors import NotFoundError

    connection = await nats.connect(
        args.nats_url,
        allow_reconnect=True,
        max_reconnect_attempts=30,
        reconnect_time_wait=1,
        connect_timeout=5,
    )
    consumer = IdempotentConsumer(args.database)
    try:
        jetstream = connection.jetstream()
        if args.replay:
            # Delete only this explicitly named diagnostic durable: its stream
            # remains intact, and a fresh ALL subscription starts at sequence 1.
            with suppress(NotFoundError):
                await jetstream.delete_consumer(args.stream, args.durable)
        subscription = await jetstream.pull_subscribe(
            subject=args.subject,
            durable=args.durable,
            stream=args.stream,
            config=ConsumerConfig(
                durable_name=args.durable,
                deliver_policy=DeliverPolicy.ALL,
                ack_policy=AckPolicy.EXPLICIT,
                max_ack_pending=100,
                ack_wait=30,
            ),
        )
        while True:
            try:
                messages = await subscription.fetch(batch=1, timeout=5)
            except nats.errors.TimeoutError:
                continue
            for message in messages:
                applied = await consumer.handle(message)
                logger.info("durable effect committed=%s", applied)
            if args.once:
                return
    finally:
        consumer.close()
        await connection.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--nats-url", default="nats://127.0.0.1:4222")
    parser.add_argument("--stream", default="CATALOG_EVENTS")
    parser.add_argument("--subject", default="catalog.event.published")
    parser.add_argument("--durable", default="catalog-contract-auditor")
    parser.add_argument("--database", type=Path, required=True)
    parser.add_argument("--once", action="store_true", help="Stop after one fetched message.")
    parser.add_argument(
        "--replay",
        action="store_true",
        help="Delete this diagnostic consumer first, then replay from stream start.",
    )
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    asyncio.run(consume(parser.parse_args()))


if __name__ == "__main__":
    main()
