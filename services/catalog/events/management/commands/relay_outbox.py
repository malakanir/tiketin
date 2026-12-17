"""Relay pending outbox rows to NATS (ADR-0005).

Run on a timer or as a sidecar. Rows are marked published only after a
successful flush, so a broker outage causes retries, not lost events.
"""

from __future__ import annotations

import asyncio
import json
import logging

from django.conf import settings
from django.core.management.base import BaseCommand
from django.utils import timezone

from events.models import OutboxEvent

logger = logging.getLogger(__name__)


class Command(BaseCommand):
    help = "Publish pending outbox events to NATS."

    def add_arguments(self, parser):
        parser.add_argument("--limit", type=int, default=100)

    def handle(self, *args, **options):
        rows = list(
            OutboxEvent.objects.filter(published_at__isnull=True).order_by("occurred_at")[
                : options["limit"]
            ]
        )
        if not rows:
            self.stdout.write("outbox empty")
            return

        envelopes = [self._envelope(row) for row in rows]

        if not settings.NATS_URL:
            # No broker configured. Marking them published keeps local runs from
            # accumulating rows forever; the warning makes it impossible to
            # mistake this for a real delivery (see ADR-0005 evidence section).
            self.stderr.write(
                self.style.WARNING(
                    f"NATS_URL is unset — {len(rows)} event(s) logged, not delivered."
                )
            )
            for envelope in envelopes:
                logger.info("outbox type=%s id=%s", envelope["type"], envelope["id"])
        else:
            try:
                self._publish_nats(envelopes)
            except Exception as exc:  # pragma: no cover - needs a live broker
                self.stderr.write(self.style.ERROR(f"NATS publish failed: {exc}"))
                return

        OutboxEvent.objects.filter(id__in=[row.id for row in rows]).update(
            published_at=timezone.now()
        )
        self.stdout.write(self.style.SUCCESS(f"published {len(rows)} event(s)"))

    @staticmethod
    def _envelope(row: OutboxEvent) -> dict:
        return {
            "id": str(row.id),
            "type": row.type,
            "version": row.version,
            "occurred_at": row.occurred_at.isoformat(),
            "trace_id": row.trace_id or None,
            "producer": "catalog",
            "data": row.payload,
        }

    @staticmethod
    def _publish_nats(envelopes: list[dict]) -> None:
        import nats

        async def send() -> None:
            nc = await nats.connect(settings.NATS_URL)
            try:
                for envelope in envelopes:
                    await nc.publish(envelope["type"], json.dumps(envelope).encode())
                await nc.flush()
            finally:
                await nc.close()

        asyncio.run(send())
