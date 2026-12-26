"""Opt-in real JetStream verification; requires a dedicated isolated broker."""

from __future__ import annotations

import asyncio
import json
import os
from unittest import skipUnless

from django.test import TestCase, override_settings

import nats
from nats.js.api import AckPolicy, ConsumerConfig, DeliverPolicy

from events.models import OutboxEvent
from events.outbox_relay import MSG_ID_HEADER, STREAM_NAME, drain_pending


@skipUnless(os.environ.get("CATALOG_TEST_NATS_URL"), "set CATALOG_TEST_NATS_URL for a dedicated broker")
class JetStreamIntegrationTests(TestCase):
    @override_settings(NATS_URL=os.environ.get("CATALOG_TEST_NATS_URL", ""))
    def test_publish_ack_and_durable_consumer_receive_the_committed_event(self):
        row = OutboxEvent.objects.create(
            type="catalog.event.published",
            version=1,
            payload={"event_id": "isolated-jetstream-test", "sections": []},
            trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
        )

        result = drain_pending()

        self.assertIsNone(result.error)
        self.assertEqual(result.published_ids, (str(row.id),))
        row.refresh_from_db()
        self.assertIsNotNone(row.published_at)

        async def receive():
            connection = await nats.connect(os.environ["CATALOG_TEST_NATS_URL"])
            try:
                jetstream = connection.jetstream()
                subscription = await jetstream.pull_subscribe(
                    subject="catalog.event.published",
                    durable="catalog-live-test",
                    stream=STREAM_NAME,
                    config=ConsumerConfig(
                        durable_name="catalog-live-test",
                        deliver_policy=DeliverPolicy.ALL,
                        ack_policy=AckPolicy.EXPLICIT,
                        ack_wait=30,
                    ),
                )
                messages = await subscription.fetch(batch=1, timeout=5)
                await messages[0].ack()
                return messages[0]
            finally:
                await connection.close()

        message = asyncio.run(receive())
        event = json.loads(message.data)
        self.assertEqual(event["id"], str(row.id))
        self.assertEqual(event["trace_id"], row.trace_id)
        self.assertEqual(message.header[MSG_ID_HEADER], str(row.id))
        self.assertEqual(json.loads(message.data)["type"], "catalog.event.published")
