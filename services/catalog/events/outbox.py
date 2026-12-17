"""Transactional outbox (ADR-0005).

The state change and the event that describes it are written in one
transaction. If the transaction rolls back, no event exists to be published.
"""

from __future__ import annotations

import logging

from django.db import transaction

from .models import Event, OutboxEvent
from .trace import current_trace_id

logger = logging.getLogger(__name__)

PUBLISHED = "catalog.event.published"
UPDATED = "catalog.event.updated"


def enqueue(event_type: str, payload: dict, version: int = 1) -> OutboxEvent:
    return OutboxEvent.objects.create(
        type=event_type,
        version=version,
        payload=payload,
        trace_id=current_trace_id() or "",
    )


def _event_payload(event: Event) -> dict:
    return {
        "event_id": str(event.id),
        "title": event.title,
        "venue_id": str(event.venue_id),
        "artist_id": str(event.artist_id) if event.artist_id else None,
        "starts_at": event.starts_at.isoformat(),
        "on_sale_at": event.on_sale_at.isoformat(),
        "state": event.state,
        "sections": [
            {
                "section_id": str(section.id),
                "name": section.name,
                "mode": section.mode,
                "capacity": section.capacity,
                "price_minor": section.price_minor,
                "currency": section.currency,
            }
            for section in event.sections.all()
        ],
    }


def publish_event(event: Event) -> OutboxEvent:
    """Publish the event and enqueue its notification atomically.

    InvalidTransition propagates, and the transaction rolls back with it.
    """
    with transaction.atomic():
        event.publish()
        outbox = enqueue(PUBLISHED, _event_payload(event))
    logger.info("event published id=%s state=%s", event.id, event.state)
    return outbox
