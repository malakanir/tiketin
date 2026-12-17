from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time

from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt

SECRET = os.environ.get("ADMISSION_TOKEN_SECRET", "dev-only-change-me").encode()
TTL = int(os.environ.get("ADMISSION_TOKEN_TTL_SECONDS", "300"))


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _sign(body: str) -> str:
    return _b64(hmac.new(SECRET, body.encode(), hashlib.sha256).digest())


def health(request):
    return JsonResponse({"status": "ok", "service": "django-bench"})


@csrf_exempt
def admission(request):
    event_id = request.GET.get("eventId") or request.GET.get("event_id")
    if not event_id:
        return JsonResponse(
            {"code": "bad_request", "message": "eventId query parameter is required"},
            status=400,
        )
    account_id = request.headers.get("X-Account-Id") or request.GET.get("accountId") or "anonymous"
    now = int(time.time())
    claims = {
        "event_id": event_id,
        "account_id": account_id,
        "band": now // 30,
        "exp": now + TTL,
    }
    body = _b64(json.dumps(claims, separators=(",", ":")).encode())
    token = body + "." + _sign(body)
    return JsonResponse({
        "token": token,
        "eventId": event_id,
        "band": claims["band"],
        "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(claims["exp"])),
    })
