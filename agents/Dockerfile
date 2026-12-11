FROM python:3.13-slim

WORKDIR /app

RUN pip install --no-cache-dir \
    "crewai[anthropic]==1.15.52" \
    "a2a-sdk[http-server]==0.3.26" \
    "httpx>=0.28.1" \
    "uvicorn>=0.30" \
    click \
    python-dotenv \
    "opentelemetry-sdk>=1.25.0" \
    "opentelemetry-exporter-otlp>=1.25.0" \
    "opentelemetry-instrumentation-httpx>=0.46b0" \
    "opentelemetry-instrumentation-starlette>=0.46b0"

COPY src/ /app

ENV PYTHONUNBUFFERED=1 \
    CREWAI_DISABLE_TELEMETRY=true \
    CREWAI_TRACING_ENABLED=false \
    OTEL_SDK_DISABLED=false

EXPOSE 8000
CMD ["python", "__main__.py", "--host", "0.0.0.0", "--port", "8000"]
