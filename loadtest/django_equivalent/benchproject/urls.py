from django.urls import path

from .views import admission, health

urlpatterns = [
    path("health/live", health),
    path("admission", admission),
]
