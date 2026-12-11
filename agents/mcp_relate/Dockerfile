FROM python:3.13-slim

WORKDIR /app

RUN pip install --no-cache-dir "mcp==1.30.0" "httpx>=0.28.1"

COPY server.py relate_tools.py /app/

# Nasiko runs uploaded MCP servers hardened (read-only rootfs, uid 65534) and sets PORT.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    IRONCLAD_GRAPH_URL=http://host.docker.internal:7400

EXPOSE 8080
CMD ["python", "server.py"]
