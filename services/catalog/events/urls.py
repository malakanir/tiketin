from django.urls import path
from rest_framework.routers import SimpleRouter

from .views import PromoterEventViewSet, PublicEventViewSet, live, ready

router = SimpleRouter(trailing_slash=False)
router.register("events", PublicEventViewSet, basename="event")
router.register("promoter/events", PromoterEventViewSet, basename="promoter-event")

urlpatterns = [
    path("health/live", live),
    path("health/ready", ready),
    *router.urls,
]
