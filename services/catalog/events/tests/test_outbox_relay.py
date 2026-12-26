from __future__ import annotations

import asyncio
import json
from io import StringIO
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from django.conf import settings
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase, override_settings

from events.models import OutboxEvent
from events.outbox_relay import (
    MSG_ID_HEADER,
    STREAM_NAME,
    SUBJECT_FILTER,
    NATSJetStreamTransport,
    drain_pending,
    encode,
    envelope,
)


class SimulatedRelayCrash(BaseException):
    """Stands in for process death after a broker accepted the message."""


class RecordingTransport:
    def __init__(self, *, fail_on_call: int | None = None, crash_after_first: bool = False):
        self.fail_on_call = fail_on_call
        self.crash_after_first = crash_after_first
        self.calls: list[str] = []
        self.accepted: list[dict] = []
        self.closed = 0

    async def publish(self, message: dict) -> None:
        event_id = message["id"]
        self.calls.append(event_id)
        if len(self.calls) == self.fail_on_call:
            raise ConnectionError("broker unavailable")
        self.accepted.append(message)
        if self.crash_after_first and len(self.accepted) == 1:
            # An accepted publish cannot be rolled back by a dead relay. It
            # must therefore remain pending and be replayed on restart.
            raise SimulatedRelayCrash()

    async def close(self) -> None:
        self.closed += 1


class RelayTestCase(TestCase):
    def make_row(self, *, trace_id: str = "") -> OutboxEvent:
        return OutboxEvent.objects.create(
            type="catalog.event.published",
            version=1,
            payload={"event_id": "documentary-domain-id", "sections": []},
            trace_id=trace_id,
        )

    @staticmethod
    def connector_for(transport: RecordingTransport):
        async def connect() -> RecordingTransport:
            return transport

        return connect

    @override_settings(NATS_URL="")
    def test_missing_broker_configuration_cannot_discard_pending_rows(self):
        row = self.make_row()

        with self.assertRaisesRegex(CommandError, "NATS_URL is required"):
            call_command("relay_outbox", stdout=StringIO(), stderr=StringIO())

        row.refresh_from_db()
        self.assertIsNone(row.published_at)

    def test_outage_then_reconnect_catches_up_without_losing_or_skipping(self):
        rows = [self.make_row(), self.make_row()]

        async def unavailable():
            raise ConnectionError("broker still down")

        failed = drain_pending(connector=unavailable)
        self.assertIsInstance(failed.error, ConnectionError)
        self.assertEqual(failed.published_count, 0)
        self.assertEqual(OutboxEvent.objects.filter(published_at__isnull=True).count(), 2)

        healthy = RecordingTransport()
        recovered = drain_pending(connector=self.connector_for(healthy))
        self.assertIsNone(recovered.error)
        self.assertEqual(recovered.published_count, 2)
        self.assertEqual([message["id"] for message in healthy.accepted], [str(row.id) for row in rows])
        self.assertEqual(OutboxEvent.objects.filter(published_at__isnull=True).count(), 0)

        drained = drain_pending(connector=self.connector_for(healthy))
        self.assertEqual(drained.published_count, 0)
        self.assertEqual(len(healthy.accepted), 2)

    def test_successful_prefix_is_marked_when_the_next_publish_fails(self):
        first, second, third = [self.make_row() for _ in range(3)]
        transport = RecordingTransport(fail_on_call=2)

        failed = drain_pending(connector=self.connector_for(transport))
        self.assertIsNotNone(failed.error)
        self.assertEqual(failed.published_ids, (str(first.id),))
        for row, published in [(first, True), (second, False), (third, False)]:
            row.refresh_from_db()
            self.assertEqual(row.published_at is not None, published)
        self.assertEqual(transport.calls, [str(first.id), str(second.id)])

        transport.fail_on_call = None
        recovered = drain_pending(connector=self.connector_for(transport))
        self.assertIsNone(recovered.error)
        self.assertEqual(recovered.published_ids, (str(second.id), str(third.id)))
        self.assertEqual(OutboxEvent.objects.filter(published_at__isnull=True).count(), 0)
        self.assertEqual(len(transport.accepted), 3)

    def test_crash_after_broker_accept_replays_the_same_id_after_restart(self):
        row = self.make_row()
        crashed = RecordingTransport(crash_after_first=True)

        with self.assertRaises(SimulatedRelayCrash):
            drain_pending(connector=self.connector_for(crashed))
        row.refresh_from_db()
        self.assertIsNone(row.published_at)
        self.assertEqual([message["id"] for message in crashed.accepted], [str(row.id)])

        restarted = RecordingTransport()
        result = drain_pending(connector=self.connector_for(restarted))
        self.assertIsNone(result.error)
        self.assertEqual(result.published_ids, (str(row.id),))
        row.refresh_from_db()
        self.assertIsNotNone(row.published_at)
        # At-least-once is real here: the same event ID crosses the broker
        # boundary twice and must be deduplicated by the consumer.
        self.assertEqual(crashed.accepted[0]["id"], restarted.accepted[0]["id"])

    def test_batch_limit_only_publishes_oldest_pending_row(self):
        first = self.make_row()
        second = self.make_row()
        transport = RecordingTransport()

        result = drain_pending(limit=1, connector=self.connector_for(transport))

        self.assertEqual(result.published_ids, (str(first.id),))
        second.refresh_from_db()
        self.assertIsNone(second.published_at)
        self.assertEqual(len(transport.accepted), 1)

    def test_existing_envelope_fixture_and_update_semantics_are_preserved(self):
        fixture = json.loads(
            (Path(settings.BASE_DIR).parents[1] / "contracts/events/fixtures/catalog-event-published-v1.json").read_text()
        )
        row = self.make_row(trace_id=fixture["trace_id"])
        row.payload = fixture["data"]
        row.save(update_fields=["payload"])

        message = envelope(row)

        self.assertEqual(set(message), {"id", "type", "version", "occurred_at", "trace_id", "producer", "data"})
        self.assertEqual(message["type"], fixture["type"])
        self.assertEqual(message["version"], fixture["version"])
        self.assertEqual(message["trace_id"], fixture["trace_id"])
        self.assertEqual(message["producer"], fixture["producer"])
        self.assertEqual(message["data"], fixture["data"])
        self.assertEqual(json.loads(encode(message)), message)

    @override_settings(
        NATS_URL="nats://127.0.0.1:4222",
        NATS_CONNECT_TIMEOUT_SECONDS=3.0,
        NATS_PUBLISH_TIMEOUT_SECONDS=4.0,
        NATS_MAX_RECONNECT_ATTEMPTS=7,
        NATS_RECONNECT_WAIT_SECONDS=0.25,
        NATS_DUPLICATE_WINDOW_SECONDS=30,
    )
    def test_real_transport_uses_bounded_reconnect_stream_and_publish_ack(self):
        connection = MagicMock()
        connection.close = AsyncMock()
        jetstream = MagicMock()
        jetstream.add_stream = AsyncMock()
        jetstream.publish = AsyncMock()
        connection.jetstream.return_value = jetstream
        row = self.make_row()
        message = envelope(row)

        with patch("nats.connect", new=AsyncMock(return_value=connection)) as connect:
            transport = asyncio.run(NATSJetStreamTransport.connect())
            asyncio.run(transport.publish(message))
            asyncio.run(transport.close())

        self.assertEqual(
            connect.await_args.args,
            ("nats://127.0.0.1:4222",),
        )
        connect.assert_awaited_once_with(
            "nats://127.0.0.1:4222",
            connect_timeout=3.0,
            allow_reconnect=True,
            max_reconnect_attempts=7,
            reconnect_time_wait=0.25,
        )
        config = jetstream.add_stream.await_args.kwargs["config"]
        self.assertEqual(config.name, STREAM_NAME)
        self.assertEqual(config.subjects, [SUBJECT_FILTER])
        self.assertEqual(config.duplicate_window, 30)
        jetstream.publish.assert_awaited_once_with(
            message["type"],
            encode(message),
            headers={MSG_ID_HEADER: message["id"]},
            timeout=4.0,
        )
        connection.close.assert_awaited_once()
