# Experimental Layer 2 YOLO-World privacy-mask detector sidecar.
# Note: Ultralytics and its pretrained weights are downloaded at build/runtime under their own license (AGPL-3.0)
# and are never bundled into the main MIT eufy-frigate-battery-bridge container image.

FROM python:3.12-slim AS builder

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /build
COPY requirements.txt .

RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-compile --requirement requirements.txt \
    && /opt/venv/bin/pip uninstall -y pip

FROM python:3.12-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH" \
    YOLO_CONFIG_DIR="/tmp/ultralytics" \
    YOLOWORLD_MODEL="yolov8s-worldv2.pt"

RUN apt-get update \
    && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /models /tmp/ultralytics \
    && chown -R 65532:65532 /app /models /tmp/ultralytics

WORKDIR /app
COPY --from=builder --chown=65532:65532 /opt/venv /opt/venv
COPY --chown=65532:65532 app.py /app/app.py

USER 65532
EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/healthz', timeout=3)"]

CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8090", "--workers", "1"]
