FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
RUN pip install --no-cache-dir Django==6.1.4 gunicorn==23.0.0
COPY benchproject ./benchproject
EXPOSE 8011
CMD ["gunicorn", "benchproject.wsgi:application", "--bind", "0.0.0.0:8011", "--workers", "4"]
