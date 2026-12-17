from __future__ import annotations

from django.db import transaction
from rest_framework import serializers

from .models import Artist, Event, Section, SectionMode, Venue


class SectionSerializer(serializers.ModelSerializer):
    priceMinor = serializers.IntegerField(source="price_minor", read_only=True)

    class Meta:
        model = Section
        fields = ["id", "name", "mode", "capacity", "priceMinor", "currency"]
        read_only_fields = fields


class EventSerializer(serializers.ModelSerializer):
    artistName = serializers.SerializerMethodField()
    venueName = serializers.CharField(source="venue.name", read_only=True)
    startsAt = serializers.DateTimeField(source="starts_at", read_only=True)
    onSaleAt = serializers.DateTimeField(source="on_sale_at", read_only=True)
    sections = SectionSerializer(many=True, read_only=True)

    class Meta:
        model = Event
        fields = [
            "id",
            "title",
            "artistName",
            "venueName",
            "startsAt",
            "onSaleAt",
            "state",
            "sections",
        ]
        read_only_fields = fields

    def get_artistName(self, obj: Event) -> str | None:
        return obj.artist.name if obj.artist_id else None


class SectionInputSerializer(serializers.Serializer):
    name = serializers.CharField(max_length=80)
    mode = serializers.ChoiceField(choices=SectionMode.choices, default=SectionMode.GA)
    capacity = serializers.IntegerField(min_value=1, max_value=100_000)
    priceMinor = serializers.IntegerField(min_value=0, default=0)
    currency = serializers.CharField(max_length=3, default="IDR")


class EventDraftSerializer(serializers.Serializer):
    """Create a draft event. Publishing is a separate, deliberate call."""

    title = serializers.CharField(max_length=200)
    artistId = serializers.UUIDField(required=False, allow_null=True)
    venueId = serializers.UUIDField()
    startsAt = serializers.DateTimeField()
    onSaleAt = serializers.DateTimeField()
    sections = SectionInputSerializer(many=True, required=False, default=list)

    def validate_venueId(self, value):
        if not Venue.objects.filter(pk=value).exists():
            raise serializers.ValidationError("unknown venue")
        return value

    def validate_artistId(self, value):
        if value is not None and not Artist.objects.filter(pk=value).exists():
            raise serializers.ValidationError("unknown artist")
        return value

    def validate(self, attrs):
        if attrs["onSaleAt"] >= attrs["startsAt"]:
            raise serializers.ValidationError({"onSaleAt": "must be before startsAt"})

        names = [section["name"] for section in attrs.get("sections", [])]
        if len(names) != len(set(names)):
            raise serializers.ValidationError({"sections": "section names must be unique"})
        return attrs

    def create(self, validated_data):
        # Field names stay camelCase to match contracts/openapi/catalog.yaml;
        # mapping to model fields happens here, in one place.
        sections = validated_data.pop("sections", [])
        with transaction.atomic():
            event = Event.objects.create(
                title=validated_data["title"],
                venue_id=validated_data["venueId"],
                artist_id=validated_data.get("artistId"),
                starts_at=validated_data["startsAt"],
                on_sale_at=validated_data["onSaleAt"],
            )
            for section in sections:
                Section.objects.create(
                    event=event,
                    name=section["name"],
                    mode=section["mode"],
                    capacity=section["capacity"],
                    price_minor=section["priceMinor"],
                    currency=section["currency"],
                )
        return event
