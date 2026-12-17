from __future__ import annotations

from django.db import connection
from django.http import JsonResponse
from rest_framework import mixins, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from .auth import IsPromoter, PromoterKeyAuthentication
from .errors import Conflict
from .models import Event, InvalidTransition
from .outbox import publish_event
from .serializers import EventDraftSerializer, EventSerializer
from .trace import set_business_attributes


class PublicEventViewSet(viewsets.ReadOnlyModelViewSet):
    """Buyer-facing reads. Drafts are excluded from the queryset, so they 404 —
    they never produce a 403 that would confirm their existence (ADR-0008)."""

    serializer_class = EventSerializer
    lookup_field = "id"

    def get_queryset(self):
        return (
            Event.objects.public()
            .select_related("artist", "venue")
            .prefetch_related("sections")
        )

    def retrieve(self, request, *args, **kwargs):
        set_business_attributes(event_id=kwargs.get("pk"))
        return super().retrieve(request, *args, **kwargs)


class PromoterEventViewSet(mixins.CreateModelMixin, viewsets.GenericViewSet):
    authentication_classes = [PromoterKeyAuthentication]
    permission_classes = [IsPromoter]
    serializer_class = EventDraftSerializer
    lookup_field = "id"

    def get_queryset(self):
        return Event.objects.prefetch_related("sections")

    def create(self, request, *args, **kwargs):
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        event = serializer.save()
        set_business_attributes(event_id=event.id)
        return Response(EventSerializer(event).data, status=201)

    @action(detail=True, methods=["post"], url_path="publish")
    def publish(self, request, id=None):
        event = self.get_object()
        set_business_attributes(event_id=event.id)
        try:
            publish_event(event)
        except InvalidTransition as exc:
            raise Conflict(str(exc)) from exc
        return Response({"id": str(event.id), "state": event.state}, status=202)


def live(request):
    return JsonResponse({"status": "ok", "service": "catalog"})


def ready(request):
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            cursor.fetchone()
    except Exception:  # pragma: no cover - depends on infrastructure
        return JsonResponse({"status": "unavailable", "database": "down"}, status=503)
    return JsonResponse({"status": "ok", "database": "ok"})
