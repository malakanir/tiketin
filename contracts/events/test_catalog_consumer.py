from __future__ import annotations

import asyncio
import json
import tempfile
from pathlib import Path
from unittest import IsolatedAsyncioTestCase, TestCase

from catalog_consumer import IdempotentConsumer, validate

FIXTURE = Path(__file__).parent / "fixtures" / "catalog-event-published-v1.json"


class Message:
    def __init__(self, data: bytes, *, fail_ack: bool = False):
        self.data = data
        self.fail_ack = fail_ack
        self.ack_count = 0
        self.nak_count = 0

    async def ack(self):
        self.ack_count += 1
        if self.fail_ack:
            raise TimeoutError("consumer ACK connection lost")

    async def nak(self):
        self.nak_count += 1


class EnvelopeFixtureTests(TestCase):
    def test_v1_catalog_fixture_matches_the_verified_contract(self):
        event = json.loads(FIXTURE.read_text())
        self.assertEqual(validate(event), event)
        self.assertEqual(validate({**event, "forward_compatible": True})["forward_compatible"], True)
        self.assertEqual(event["producer"], "catalog")
        self.assertEqual(event["type"], "catalog.event.published")
        self.assertEqual(event["version"], 1)
        self.assertNotEqual(event["id"], event["data"]["event_id"])
        self.assertNotEqual(event["id"], event["trace_id"])

    def test_missing_envelope_field_is_rejected(self):
        event = json.loads(FIXTURE.read_text())
        del event["id"]
        with self.assertRaisesRegex(ValueError, "missing one or more"):
            validate(event)


class IdempotentConsumerTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.database = Path(self.temporary_directory.name) / "ledger.sqlite3"
        self.event = json.loads(FIXTURE.read_text())
        self.consumer = IdempotentConsumer(self.database)

    async def asyncTearDown(self):
        self.consumer.close()
        self.temporary_directory.cleanup()

    async def test_first_delivery_commits_and_acks_then_duplicate_has_one_effect(self):
        first = Message(json.dumps(self.event).encode())
        replay = Message(json.dumps(self.event).encode())

        self.assertTrue(await self.consumer.handle(first))
        self.assertFalse(await self.consumer.handle(replay))

        self.assertEqual(first.ack_count, 1)
        self.assertEqual(replay.ack_count, 1)
        self.assertEqual(first.nak_count, 0)
        self.assertEqual(replay.nak_count, 0)
        self.assertEqual(self.consumer.applied_ids(), [self.event["id"]])

    async def test_deduplication_survives_consumer_restart(self):
        self.assertTrue(await self.consumer.handle(Message(json.dumps(self.event).encode())))
        self.consumer.close()
        self.consumer = IdempotentConsumer(self.database)

        self.assertFalse(await self.consumer.handle(Message(json.dumps(self.event).encode())))
        self.assertEqual(self.consumer.applied_ids(), [self.event["id"]])

    async def test_lost_ack_redelivery_does_not_repeat_the_committed_effect(self):
        failed_ack = Message(json.dumps(self.event).encode(), fail_ack=True)
        with self.assertRaisesRegex(TimeoutError, "ACK connection lost"):
            await self.consumer.handle(failed_ack)

        redelivery = Message(json.dumps(self.event).encode())
        self.assertFalse(await self.consumer.handle(redelivery))
        self.assertEqual(redelivery.ack_count, 1)
        self.assertEqual(self.consumer.applied_ids(), [self.event["id"]])

    async def test_failed_processing_is_negatively_acknowledged_without_an_effect(self):
        malformed = Message(b'{"type": "missing-required-fields"}')

        self.assertFalse(await self.consumer.handle(malformed))

        self.assertEqual(malformed.ack_count, 0)
        self.assertEqual(malformed.nak_count, 1)
        self.assertEqual(self.consumer.applied_ids(), [])
