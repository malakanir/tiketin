from __future__ import annotations

import uuid

from django.db import models
from django.utils import timezone


def uuid7() -> uuid.UUID:
    """Time-ordered, non-enumerable identifier (ADR-0008, control 3)."""
    return uuid.uuid7()


class InvalidTransition(Exception):
    """An event lifecycle move that the domain does not allow (maps to 409)."""


class Artist(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid7, editable=False)
    name = models.CharField(max_length=200)
    slug = models.SlugField(max_length=200, unique=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["name"]

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.name


class Venue(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid7, editable=False)
    name = models.CharField(max_length=200)
    city = models.CharField(max_length=120)
    country = models.CharField(max_length=2, default="ID")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["name"]

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.name


class EventState(models.TextChoices):
    DRAFT = "DRAFT", "Draft"
    SCHEDULED = "SCHEDULED", "Scheduled"
    ON_SALE = "ON_SALE", "On sale"
    SOLD_OUT = "SOLD_OUT", "Sold out"
    CLOSED = "CLOSED", "Closed"


class EventQuerySet(models.QuerySet):
    def public(self) -> "EventQuerySet":
        """Everything a buyer is allowed to see. Drafts are invisible, not 403."""
        return self.exclude(state=EventState.DRAFT)


class Event(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid7, editable=False)
    title = models.CharField(max_length=200)
    artist = models.ForeignKey(
        Artist, null=True, blank=True, on_delete=models.PROTECT, related_name="events"
    )
    venue = models.ForeignKey(Venue, on_delete=models.PROTECT, related_name="events")
    starts_at = models.DateTimeField()
    on_sale_at = models.DateTimeField()
    state = models.CharField(
        max_length=16, choices=EventState.choices, default=EventState.DRAFT, db_index=True
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    objects = EventQuerySet.as_manager()

    class Meta:
        ordering = ["starts_at"]
        indexes = [
            models.Index(fields=["state", "on_sale_at"], name="event_state_onsale_idx"),
            models.Index(fields=["venue", "starts_at"], name="event_venue_starts_idx"),
        ]

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.title

    @property
    def is_public(self) -> bool:
        return self.state != EventState.DRAFT

    def publish(self) -> str:
        """Move a draft or scheduled event to a sellable state.

        Raises InvalidTransition rather than silently correcting anything: a
        publish with no capacity is an operator error, not a warning.
        """
        if self.state not in (EventState.DRAFT, EventState.SCHEDULED):
            raise InvalidTransition(f"cannot publish an event in state {self.state}")

        sections = list(self.sections.all())
        if not sections:
            raise InvalidTransition("event has no sections")
        empty = [s.name for s in sections if s.capacity <= 0]
        if empty:
            raise InvalidTransition(f"sections without capacity: {', '.join(empty)}")

        self.state = (
            EventState.ON_SALE if self.on_sale_at <= timezone.now() else EventState.SCHEDULED
        )
        self.save(update_fields=["state", "updated_at"])
        return self.state

    def close(self) -> str:
        if self.state == EventState.CLOSED:
            return self.state
        self.state = EventState.CLOSED
        self.save(update_fields=["state", "updated_at"])
        return self.state


class SectionMode(models.TextChoices):
    GA = "GA", "General admission"
    ASSIGNED = "ASSIGNED", "Reserved seat"


class Section(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid7, editable=False)
    event = models.ForeignKey(Event, on_delete=models.CASCADE, related_name="sections")
    name = models.CharField(max_length=80)
    mode = models.CharField(max_length=8, choices=SectionMode.choices, default=SectionMode.GA)
    capacity = models.PositiveIntegerField()
    price_minor = models.PositiveBigIntegerField(default=0)
    currency = models.CharField(max_length=3, default="IDR")

    class Meta:
        ordering = ["name"]
        constraints = [
            models.UniqueConstraint(fields=["event", "name"], name="uniq_section_name_per_event"),
            models.CheckConstraint(condition=models.Q(capacity__gt=0), name="section_capacity_gt_0"),
            models.CheckConstraint(
                condition=models.Q(capacity__lte=100_000), name="section_capacity_sane"
            ),
        ]

    def __str__(self) -> str:  # pragma: no cover - trivial
        return f"{self.event_id}/{self.name}"


class Seat(models.Model):
    """Only meaningful for ASSIGNED sections; GA sections sell units, not seats."""

    id = models.UUIDField(primary_key=True, default=uuid7, editable=False)
    section = models.ForeignKey(Section, on_delete=models.CASCADE, related_name="seats")
    label = models.CharField(max_length=32)
    row = models.CharField(max_length=8, blank=True)
    number = models.PositiveIntegerField(null=True, blank=True)

    class Meta:
        ordering = ["label"]
        constraints = [
            models.UniqueConstraint(fields=["section", "label"], name="uniq_seat_label_per_section")
        ]

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.label


class OutboxEvent(models.Model):
    """Transactional outbox (ADR-0005). Written in the same transaction as the
    state change, then relayed to NATS by `manage.py relay_outbox`."""

    id = models.UUIDField(primary_key=True, default=uuid7, editable=False)
    type = models.CharField(max_length=200)
    version = models.PositiveSmallIntegerField(default=1)
    payload = models.JSONField()
    occurred_at = models.DateTimeField(auto_now_add=True)
    published_at = models.DateTimeField(null=True, blank=True, db_index=True)
    trace_id = models.CharField(max_length=32, blank=True)

    class Meta:
        ordering = ["occurred_at"]
        indexes = [models.Index(fields=["published_at", "occurred_at"], name="outbox_pending_idx")]

    def __str__(self) -> str:  # pragma: no cover - trivial
        return self.type
