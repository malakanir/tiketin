"""Minimal Django project for the ADR-0001 edge-vs-Django comparison.

This is a benchmark harness, not a product service. It exposes one endpoint
that does the same work as edge's /admission (HMAC-SHA256 token issue + JSON),
so both runtimes can be measured under identical k6 load.
"""

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
SECRET_KEY = "bench-only"
DEBUG = False
ALLOWED_HOSTS = ["*"]
ROOT_URLCONF = "benchproject.urls"
WSGI_APPLICATION = "benchproject.wsgi.application"
DATABASES = {}
INSTALLED_APPS = []
MIDDLEWARE = []
USE_TZ = True
LOGGING = {"version": 1, "disable_existing_loggers": False}
