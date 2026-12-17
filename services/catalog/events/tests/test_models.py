from __future__ import annotations

from datetime import timedelta

from django.db import IntegrityError, transaction
from django.test import TestCase
from django.utils import timezone

from events.models import Event, EventState, InvalidTransition, Section

from .factories import make_event, make_venue


class IdentifierTests(TestCase):
    def test_ids_are_time_ordered_uuid7(self):
        first = make_event(title="First")
        second = make_event(title="Second", venue=make_venue("Other Arena"))
        # UUIDv7 sorts by creation time, which is what makes the primary key
        # index behave like an append-only sequence (ADR-0008, control 3).
        self.assertLess(str(first.id), str(second.id))

    def test_ids_are_not_sequential_integers(self):
        event = make_event()
        self.assertEqual(len(str(event.id)), 36)
        self.assertIn("-", str(event.id))


class PublishTests(TestCase):
    def test_publish_requires_sections(self):
        event = make_event(state=EventState.DRAFT, with_section=False)
        with self.assertRaises(InvalidTransition):
            event.publish()
        event.refresh_from_db()
        self.assertEqual(event.state, EventState.DRAFT)

    def test_publish_with_past_on_sale_date_goes_on_sale(self):
        event = make_event(state=EventState.DRAFT, on_sale_offset_minutes=-5)
        self.assertEqual(event.publish(), EventState.ON_SALE)

    def test_publish_with_future_on_sale_date_is_scheduled(self):
        event = make_event(state=EventState.DRAFT, on_sale_offset_minutes=60)
        self.assertEqual(event.publish(), EventState.SCHEDULED)

    def test_publish_twice_is_rejected(self):
        event = make_event(state=EventState.DRAFT)
        event.publish()
        with self.assertRaises(InvalidTransition):
            event.publish()

    def test_publish_rolls_back_on_failure(self):
        event = make_event(state=EventState.DRAFT, with_section=False)
        with self.assertRaises(InvalidTransition):
            with transaction.atomic():
                event.publish()
        event.refresh_from_db()
        self.assertEqual(event.state, EventState.DRAFT)


class SectionConstraintTests(TestCase):
    def test_zero_capacity_is_rejected_by_the_database(self):
        event = make_event()
        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                Section.objects.create(event=event, name="Empty", capacity=0)

    def test_capacity_upper_bound_is_enforced(self):
        event = make_event()
        with self.assertRaises(IntegrityError):
            with transaction.atomic():
                Section.objects.create(event=event, name="Huge", capacity=100_001)


class CloseTests(TestCase):
    def test_close_is_idempotent(self):
        event = make_event()
        self.assertEqual(event.close(), EventState.CLOSED)
        self.assertEqual(event.close(), EventState.CLOSED)
        self.assertEqual(Event.objects.get(pk=event.pk).state, EventState.CLOSED)

    def test_closed_event_cannot_be_published(self):
        event = make_event(state=EventState.DRAFT)
        event.close()
        with self.assertRaises(InvalidTransition):
            event.publish()
        self.assertGreater(timezone.now(), event.created_at - timedelta(seconds=1))
