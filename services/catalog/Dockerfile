# Django — scaffolding not yet created.
# Generate with: django-admin startproject catalog .
FROM python:3.12-slim AS base
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE 8001
CMD ["gunicorn", "catalog.wsgi:application", "--bind", "0.0.0.0:8001", "--workers", "4"]
