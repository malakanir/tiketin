"""Create a small, obviously fake catalog for local development."""

from __future__ import annotations

from datetime import timedelta

from django.core.management.base import BaseCommand
from django.utils import timezone

from events.models import Artist, Event, Seat, Section, SectionMode, Venue


class Command(BaseCommand):
    help = "Seed one venue, two artists and three events (one draft)."

    def handle(self, *args, **options):
        now = timezone.now()

        venue, _ = Venue.objects.get_or_create(
            name="Istora Senayan", defaults={"city": "Jakarta", "country": "ID"}
        )
        artist, _ = Artist.objects.get_or_create(slug="noise-unit", defaults={"name": "Noise Unit"})
        other, _ = Artist.objects.get_or_create(slug="static-bloom", defaults={"name": "Static Bloom"})

        on_sale, created = Event.objects.get_or_create(
            title="Noise Unit - Live in Jakarta",
            defaults={
                "artist": artist,
                "venue": venue,
                "starts_at": now + timedelta(days=30),
                "on_sale_at": now - timedelta(minutes=5),
                "state": "ON_SALE",
            },
        )
        if created:
            ga = Section.objects.create(
                event=on_sale, name="Festival", mode=SectionMode.GA, capacity=500, price_minor=350_000
            )
            assigned = Section.objects.create(
                event=on_sale,
                name="Tribune",
                mode=SectionMode.ASSIGNED,
                capacity=24,
                price_minor=750_000,
            )
            Section.objects.create(
                event=on_sale, name="VIP", mode=SectionMode.GA, capacity=60, price_minor=1_500_000
            )
            for index in range(24):
                Seat.objects.create(
                    section=assigned,
                    label=f"T{index + 1}",
                    row="T",
                    number=index + 1,
                )
            del ga

        scheduled, created = Event.objects.get_or_create(
            title="Static Bloom - Album Launch",
            defaults={
                "artist": other,
                "venue": venue,
                "starts_at": now + timedelta(days=60),
                "on_sale_at": now + timedelta(days=7),
                "state": "SCHEDULED",
            },
        )
        if created:
            Section.objects.create(
                event=scheduled, name="Festival", mode=SectionMode.GA, capacity=800, price_minor=250_000
            )

        Event.objects.get_or_create(
            title="Unannounced Show (draft - must 404 publicly)",
            defaults={
                "artist": other,
                "venue": venue,
                "starts_at": now + timedelta(days=90),
                "on_sale_at": now + timedelta(days=30),
                "state": "DRAFT",
            },
        )

        self.stdout.write(self.style.SUCCESS("seeded catalog"))
