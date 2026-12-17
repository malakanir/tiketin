from __future__ import annotations

from datetime import timedelta

from django.conf import settings
from django.test import TestCase
from django.utils import timezone
from rest_framework.test import APIClient

from events.models import Event, EventState, OutboxEvent

from .factories import make_artist, make_event, make_venue

KEY = "test-promoter-key"


def payload(*, sections=None, on_sale_offset_minutes: int = -5) -> dict:
    now = timezone.now()
    return {
        "title": "Promoter Show",
        "venueId": str(make_venue("Promoter Arena").id),
        "startsAt": (now + timedelta(days=30)).isoformat(),
        "onSaleAt": (now + timedelta(minutes=on_sale_offset_minutes)).isoformat(),
        "sections": sections
        if sections is not None
        else [
            {"name": "Festival", "mode": "GA", "capacity": 200, "priceMinor": 300_000},
            {"name": "VIP", "mode": "GA", "capacity": 20, "priceMinor": 900_000},
        ],
    }


class PromoterAuthTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        settings.PROMOTER_API_KEY = KEY

    def test_create_without_key_is_forbidden(self):
        response = self.client.post("/promoter/events", payload(), format="json")
        self.assertIn(response.status_code, (401, 403))
        self.assertNotEqual(Event.objects.count(), 1)

    def test_create_with_wrong_key_is_forbidden(self):
        response = self.client.post(
            "/promoter/events", payload(), format="json", headers={"X-Promoter-Key": "nope"}
        )
        self.assertIn(response.status_code, (401, 403))


class PromoterCreateTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        settings.PROMOTER_API_KEY = KEY
        self.auth = {"X-Promoter-Key": KEY}

    def test_create_returns_draft_with_sections(self):
        response = self.client.post("/promoter/events", payload(), format="json", headers=self.auth)
        self.assertEqual(response.status_code, 201)
        body = response.json()
        self.assertEqual(body["state"], "DRAFT")
        self.assertEqual(len(body["sections"]), 2)
        self.assertEqual(Event.objects.count(), 1)

    def test_new_event_is_not_publicly_visible(self):
        created = self.client.post(
            "/promoter/events", payload(), format="json", headers=self.auth
        ).json()
        public = self.client.get(f"/events/{created['id']}")
        self.assertEqual(public.status_code, 404)

    def test_on_sale_after_start_is_rejected(self):
        body = payload()
        body["onSaleAt"] = (timezone.now() + timedelta(days=40)).isoformat()
        response = self.client.post("/promoter/events", body, format="json", headers=self.auth)
        self.assertEqual(response.status_code, 400)
        self.assertIn("onSaleAt", str(response.json()["message"]))

    def test_unknown_venue_is_rejected(self):
        body = payload()
        body["venueId"] = "00000000-0000-0000-0000-000000000000"
        response = self.client.post("/promoter/events", body, format="json", headers=self.auth)
        self.assertEqual(response.status_code, 400)

    def test_duplicate_section_names_are_rejected(self):
        body = payload(sections=[{"name": "A", "capacity": 10}, {"name": "A", "capacity": 10}])
        response = self.client.post("/promoter/events", body, format="json", headers=self.auth)
        self.assertEqual(response.status_code, 400)

    def test_artist_is_optional(self):
        body = payload()
        body["artistId"] = str(make_artist().id)
        response = self.client.post("/promoter/events", body, format="json", headers=self.auth)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["artistName"], "Test Artist")


class PromoterPublishTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        settings.PROMOTER_API_KEY = KEY
        self.auth = {"X-Promoter-Key": KEY}

    def _create(self, **kwargs) -> dict:
        return self.client.post(
            "/promoter/events", payload(**kwargs), format="json", headers=self.auth
        ).json()

    def test_publish_moves_event_on_sale(self):
        created = self._create()
        response = self.client.post(
            f"/promoter/events/{created['id']}/publish", headers=self.auth
        )
        self.assertEqual(response.status_code, 202)
        self.assertEqual(response.json()["state"], "ON_SALE")
        self.assertEqual(Event.objects.get(pk=created["id"]).state, EventState.ON_SALE)

    def test_publish_is_visible_publicly_afterwards(self):
        created = self._create()
        self.client.post(f"/promoter/events/{created['id']}/publish", headers=self.auth)
        self.assertEqual(self.client.get(f"/events/{created['id']}").status_code, 200)

    def test_publish_without_sections_conflicts(self):
        created = self._create(sections=[])
        response = self.client.post(
            f"/promoter/events/{created['id']}/publish", headers=self.auth
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], "conflict")

    def test_publish_twice_conflicts(self):
        created = self._create()
        self.client.post(f"/promoter/events/{created['id']}/publish", headers=self.auth)
        second = self.client.post(
            f"/promoter/events/{created['id']}/publish", headers=self.auth
        )
        self.assertEqual(second.status_code, 409)

    def test_publish_writes_exactly_one_outbox_event(self):
        created = self._create()
        self.client.post(f"/promoter/events/{created['id']}/publish", headers=self.auth)

        rows = OutboxEvent.objects.all()
        self.assertEqual(rows.count(), 1)
        row = rows.get()
        self.assertEqual(row.type, "catalog.event.published")
        self.assertEqual(row.payload["event_id"], created["id"])
        self.assertEqual(len(row.payload["sections"]), 2)
        self.assertIsNone(row.published_at)

    def test_failed_publish_writes_no_outbox_event(self):
        created = self._create(sections=[])
        self.client.post(f"/promoter/events/{created['id']}/publish", headers=self.auth)
        self.assertEqual(OutboxEvent.objects.count(), 0)

    def test_outbox_event_records_the_incoming_trace_id(self):
        created = self._create()
        trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
        self.client.post(
            f"/promoter/events/{created['id']}/publish",
            headers={**self.auth, "traceparent": f"00-{trace_id}-00f067aa0ba902b7-01"},
        )
        self.assertEqual(OutboxEvent.objects.get().trace_id, trace_id)

    def test_publish_unknown_event_is_404(self):
        response = self.client.post(
            "/promoter/events/00000000-0000-0000-0000-000000000000/publish", headers=self.auth
        )
        self.assertEqual(response.status_code, 404)


class PromoterIsolationTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        settings.PROMOTER_API_KEY = KEY

    def test_promoter_endpoints_are_not_reachable_without_key(self):
        event = make_event(state=EventState.DRAFT)
        response = self.client.post(f"/promoter/events/{event.id}/publish")
        self.assertIn(response.status_code, (401, 403))
        event.refresh_from_db()
        self.assertEqual(event.state, EventState.DRAFT)
