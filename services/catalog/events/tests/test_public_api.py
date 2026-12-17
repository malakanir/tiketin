from __future__ import annotations

from django.test import TestCase
from rest_framework.test import APIClient

from events.models import EventState

from .factories import make_event

TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736"
TRACEPARENT = f"00-{TRACE_ID}-00f067aa0ba902b7-01"


class PublicEventApiTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.published = make_event(title="Published Show", state=EventState.ON_SALE)
        self.draft = make_event(title="Secret Show", state=EventState.DRAFT)

    def test_list_excludes_drafts(self):
        response = self.client.get("/events")
        self.assertEqual(response.status_code, 200)
        titles = [row["title"] for row in response.json()]
        self.assertIn("Published Show", titles)
        self.assertNotIn("Secret Show", titles)

    def test_detail_returns_camel_case_contract_shape(self):
        response = self.client.get(f"/events/{self.published.id}")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(
            set(body),
            {"id", "title", "artistName", "venueName", "startsAt", "onSaleAt", "state", "sections"},
        )
        self.assertEqual(body["state"], "ON_SALE")
        self.assertEqual(body["sections"][0]["priceMinor"], 350_000)

    def test_draft_detail_is_404_not_403(self):
        response = self.client.get(f"/events/{self.draft.id}")
        self.assertEqual(response.status_code, 404)
        body = response.json()
        self.assertEqual(body["code"], "not_found")
        self.assertIn("traceId", body)

    def test_unknown_id_is_indistinguishable_from_draft(self):
        draft_response = self.client.get(f"/events/{self.draft.id}")
        missing_response = self.client.get("/events/00000000-0000-0000-0000-000000000000")
        self.assertEqual(draft_response.status_code, missing_response.status_code)
        self.assertEqual(
            set(draft_response.json()), set(missing_response.json())
        )


class TracePropagationTests(TestCase):
    def setUp(self):
        self.client = APIClient()
        self.event = make_event(state=EventState.ON_SALE)

    def test_incoming_traceparent_is_adopted(self):
        response = self.client.get("/events", headers={"traceparent": TRACEPARENT})
        self.assertEqual(response["X-Trace-Id"], TRACE_ID)

    def test_error_body_carries_the_same_trace_id(self):
        response = self.client.get(
            "/events/00000000-0000-0000-0000-000000000000",
            headers={"traceparent": TRACEPARENT},
        )
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()["traceId"], TRACE_ID)

    def test_missing_traceparent_still_produces_a_trace_id(self):
        response = self.client.get("/events")
        self.assertEqual(len(response["X-Trace-Id"]), 32)

    def test_malformed_traceparent_is_ignored(self):
        response = self.client.get("/events", headers={"traceparent": "garbage"})
        self.assertEqual(len(response["X-Trace-Id"]), 32)
        self.assertNotEqual(response["X-Trace-Id"], "garbage")


class HealthTests(TestCase):
    def test_live(self):
        self.assertEqual(APIClient().get("/health/live").status_code, 200)

    def test_ready(self):
        self.assertEqual(APIClient().get("/health/ready").status_code, 200)
