"""Durable NATS JetStream transport for catalog's transactional outbox.

A transport acknowledgement means JetStream accepted the publish, not that a
consumer has processed it. Consumers still need explicit, idempotent handling.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Protocol

from django.conf import settings
from django.utils import timezone

from .models import OutboxEvent

logger = logging.getLogger(__name__)

# NATS stream names cannot contain '.', unlike the catalog.> subject space.
STREAM_NAME = "CATALOG_EVENTS"
SUBJECT_FILTER = "catalog.>"
MSG_ID_HEADER = "Nats-Msg-Id"


def envelope(row: OutboxEvent) -> dict:
    """Keep the established, transport-independent event contract unchanged."""
    return {
        "id": str(row.id),
        "type": row.type,
        "version": row.version,
        "occurred_at": row.occurred_at.isoformat(),
        "trace_id": row.trace_id or None,
        "producer": "catalog",
        "data": row.payload,
    }


def encode(message: dict) -> bytes:
    return json.dumps(
        message, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")


class Transport(Protocol):
    async def publish(self, message: dict) -> None: ...

    async def close(self) -> None: ...


Connector = Callable[[], Awaitable[Transport]]


class NATSJetStreamTransport:
    """One connected catalog publisher, including its stream declaration."""

    def __init__(self, connection, jetstream) -> None:
        self._connection = connection
        self._jetstream = jetstream

    @classmethod
    async def connect(cls) -> NATSJetStreamTransport:
        import nats
        from nats.js.api import StorageType, StreamConfig

        # Reconnection must be finite: a wedged relay has to fail visibly so
        # its supervisor can restart it. --follow retries a fresh connection
        # after each failed batch while the durable rows remain pending.
        connection = await nats.connect(
            settings.NATS_URL,
            connect_timeout=settings.NATS_CONNECT_TIMEOUT_SECONDS,
            allow_reconnect=True,
            max_reconnect_attempts=settings.NATS_MAX_RECONNECT_ATTEMPTS,
            reconnect_time_wait=settings.NATS_RECONNECT_WAIT_SECONDS,
        )
        try:
            jetstream = connection.jetstream()
            await jetstream.add_stream(
                config=StreamConfig(
                    name=STREAM_NAME,
                    subjects=[SUBJECT_FILTER],
                    storage=StorageType.FILE,
                    duplicate_window=settings.NATS_DUPLICATE_WINDOW_SECONDS,
                )
            )
        except BaseException:
            await connection.close()
            raise
        return cls(connection, jetstream)

    async def publish(self, message: dict) -> None:
        # Waiting for PubAck is the publisher delivery boundary. Msg-Id also
        # suppresses retries within the stream's configured duplicate window;
        # it does not replace consumer idempotence after that window expires.
        await self._jetstream.publish(
            message["type"],
            encode(message),
            headers={MSG_ID_HEADER: message["id"]},
            timeout=settings.NATS_PUBLISH_TIMEOUT_SECONDS,
        )

    async def close(self) -> None:
        await self._connection.close()


@dataclass(frozen=True)
class RelayResult:
    """Successful IDs are retained even when a later publish fails."""

    published_ids: tuple[str, ...] = field(default_factory=tuple)
    error: Exception | None = None

    @property
    def published_count(self) -> int:
        return len(self.published_ids)


async def _publish_batch(rows: list[OutboxEvent], connector: Connector) -> RelayResult:
    transport = None
    acknowledged: list[str] = []
    error = None
    try:
        transport = await connector()
        for row in rows:
            message = envelope(row)
            # Deliberately stop at the first failed delivery. Previously acked
            # IDs are returned so the synchronous caller can persist them.
            await transport.publish(message)
            acknowledged.append(message["id"])
    except Exception as exc:
        error = exc
    finally:
        if transport is not None:
            try:
                await transport.close()
            except Exception as exc:
                logger.warning("outbox NATS close failed", exc_info=True)
                if error is None:
                    error = exc

    return RelayResult(tuple(acknowledged), error)


def drain_pending(*, limit: int = 100, connector: Connector | None = None) -> RelayResult:
    """Publish a pending batch once and record only acknowledged IDs.

    Django ORM work intentionally stays in this synchronous caller: holding a
    database transaction over network I/O is neither needed nor desirable.
    Concurrent relays may duplicate a publish; stable event IDs and idempotent
    consumers make that safe under the at-least-once contract.
    """
    if limit < 1:
        raise ValueError("outbox batch limit must be positive")

    rows = list(
        OutboxEvent.objects.filter(published_at__isnull=True)
        .order_by("occurred_at", "id")[:limit]
    )
    if not rows:
        return RelayResult()

    if connector is None and not settings.NATS_URL:
        return RelayResult(error=RuntimeError("NATS_URL is required to relay catalog events"))

    result = asyncio.run(_publish_batch(rows, connector or NATSJetStreamTransport.connect))
    if result.published_ids:
        OutboxEvent.objects.filter(
            id__in=result.published_ids, published_at__isnull=True
        ).update(published_at=timezone.now())
        logger.info("outbox acknowledged event_ids=%s", ",".join(result.published_ids))
    return result
