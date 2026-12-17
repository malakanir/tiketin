from __future__ import annotations

from datetime import timedelta

from django.utils import timezone

from events.models import Artist, Event, EventState, Section, SectionMode, Venue


def make_venue(name: str = "Test Arena") -> Venue:
    return Venue.objects.create(name=name, city="Jakarta", country="ID")


def make_artist(name: str = "Test Artist", slug: str = "test-artist") -> Artist:
    return Artist.objects.create(name=name, slug=slug)


def make_event(
    *,
    title: str = "Test Show",
    state: str = EventState.ON_SALE,
    on_sale_offset_minutes: int = -5,
    capacity: int = 100,
    with_section: bool = True,
    venue: Venue | None = None,
    artist: Artist | None = None,
) -> Event:
    now = timezone.now()
    event = Event.objects.create(
        title=title,
        venue=venue or make_venue(),
        artist=artist,
        starts_at=now + timedelta(days=30),
        on_sale_at=now + timedelta(minutes=on_sale_offset_minutes),
        state=state,
    )
    if with_section:
        Section.objects.create(
            event=event,
            name="Festival",
            mode=SectionMode.GA,
            capacity=capacity,
            price_minor=350_000,
        )
    return event
