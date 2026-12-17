"""Promoter authentication — a stub, and labelled as one.

Real operator identity belongs to the payments service (ADR-0008, control 1:
short-lived tokens, revocation on offboarding). Until that exists, a shared key
from the environment gates the promoter endpoints so they are never public by
accident.
"""

from __future__ import annotations

from django.conf import settings
from rest_framework.authentication import BaseAuthentication
from rest_framework.exceptions import AuthenticationFailed
from rest_framework.permissions import BasePermission


class PromoterPrincipal:
    is_authenticated = True
    is_anonymous = False
    is_promoter = True

    def __str__(self) -> str:  # pragma: no cover - trivial
        return "promoter"


class PromoterKeyAuthentication(BaseAuthentication):
    header = "X-Promoter-Key"

    def authenticate(self, request):
        key = request.headers.get(self.header)
        if not key:
            return None
        if not settings.PROMOTER_API_KEY or key != settings.PROMOTER_API_KEY:
            raise AuthenticationFailed("invalid promoter key")
        return (PromoterPrincipal(), None)


class IsPromoter(BasePermission):
    message = "promoter credentials required"

    def has_permission(self, request, view) -> bool:
        return bool(getattr(request.user, "is_promoter", False))
