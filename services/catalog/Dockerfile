# Django catalog service: migrations run in entrypoint.sh before gunicorn.
# Python 3.14+ is required: events/models.py uses the stdlib uuid.uuid7().
FROM python:3.14-slim AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
RUN sed -i 's/\r$//' entrypoint.sh && chmod +x entrypoint.sh
EXPOSE 8001
CMD ["./entrypoint.sh"]
