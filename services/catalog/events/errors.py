"""Uniform error envelope: {code, message, traceId} (contracts/openapi/*)."""

from __future__ import annotations

from rest_framework import status
from rest_framework.exceptions import APIException
from rest_framework.response import Response
from rest_framework.views import exception_handler as drf_exception_handler

from .trace import current_trace_id

CODE_BY_STATUS = {
    status.HTTP_400_BAD_REQUEST: "validation_error",
    status.HTTP_401_UNAUTHORIZED: "unauthenticated",
    status.HTTP_403_FORBIDDEN: "forbidden",
    status.HTTP_404_NOT_FOUND: "not_found",
    status.HTTP_405_METHOD_NOT_ALLOWED: "method_not_allowed",
    status.HTTP_409_CONFLICT: "conflict",
    status.HTTP_429_TOO_MANY_REQUESTS: "throttled",
}


class Conflict(APIException):
    status_code = status.HTTP_409_CONFLICT
    default_detail = "conflict"
    default_code = "conflict"


def exception_handler(exc, context):
    response = drf_exception_handler(exc, context)
    if response is None:
        return None  # unhandled: let Django produce a 500 and log it

    trace_id = current_trace_id() or "-"
    data = response.data

    if isinstance(data, dict) and data.get("code"):
        data.setdefault("traceId", trace_id)
        return response

    if isinstance(data, dict) and "detail" in data:
        message: object = str(data["detail"])
    else:
        message = data

    response.data = {
        "code": CODE_BY_STATUS.get(response.status_code, "error"),
        "message": message,
        "traceId": trace_id,
    }
    return Response(response.data, status=response.status_code, headers=response.headers)
