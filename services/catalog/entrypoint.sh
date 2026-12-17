#!/bin/sh
# Apply schema migrations before serving. Postgres health is already gated by
# compose's depends_on; if migrate fails we want the container to fail loudly
# rather than serve against a half-built schema.
set -eu

python manage.py migrate --noinput

# Optional demo data (only when explicitly asked; never in production).
if [ "${SEED_DEMO:-0}" = "1" ]; then
    python manage.py seed_demo
fi

exec gunicorn catalog.wsgi:application \
    --bind "0.0.0.0:${PORT:-8001}" \
    --workers "${GUNICORN_WORKERS:-4}" \
    --access-logfile - \
    --error-logfile -
