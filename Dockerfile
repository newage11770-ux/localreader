# LocalReader Studio — Memory-Hardened Docker Image for Render Free (512 MB) & Cloud
FROM python:3.11-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2 \
    OMP_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    ORT_DISABLE_ALL_THREAD_SPINNING=1 \
    PORT=7860 \
    LOCALREADER_DOCKER=1 \
    LOCALREADER_CONCURRENCY=2 \
    LOCALREADER_CACHE_MB=40 \
    LOCALREADER_CACHE_MAX_ENTRIES=300 \
    LOCALREADER_PIPER_IDLE_SEC=120 \
    LOCALREADER_PIPER_DIR=/app/models/piper \
    TMPDIR=/tmp \
    HOME=/home/user

# Minimal system packages for Piper phonemization & HTTPS downloads
RUN apt-get update && \
    apt-get install -y --no-install-recommends espeak-ng ca-certificates curl && \
    rm -rf /var/lib/apt/lists/*

# Create non-root UID 1000 user
RUN useradd -m -u 1000 user

WORKDIR /app

# Install Python dependencies + self-hosted Piper ONNX neural TTS backup
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --upgrade pip && \
    pip install --no-cache-dir -r /app/requirements.txt && \
    pip install --no-cache-dir "piper-tts>=1.3.0"

# Pre-download compact self-hosted Piper ONNX neural voices (Male Ryan + Female Lessac)
RUN mkdir -p /app/models/piper && \
    curl -fsSL -o /app/models/piper/en_US-ryan-medium.onnx \
      "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/medium/en_US-ryan-medium.onnx" && \
    curl -fsSL -o /app/models/piper/en_US-ryan-medium.onnx.json \
      "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/ryan/medium/en_US-ryan-medium.onnx.json" && \
    curl -fsSL -o /app/models/piper/en_US-lessac-medium.onnx \
      "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx" && \
    curl -fsSL -o /app/models/piper/en_US-lessac-medium.onnx.json \
      "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/medium/en_US-lessac-medium.onnx.json"

# Copy application backend and frontend
COPY backend/ /app/backend/
COPY frontend/ /app/frontend/

# Ensure /app and /tmp cache & export dirs are writable by non-root UID 1000
RUN mkdir -p /tmp/localreader_exports /tmp/localreader_cache && \
    chown -R 1000:1000 /app /tmp/localreader_exports /tmp/localreader_cache && \
    chmod -R u+rwX /app && \
    chmod 1777 /tmp

USER 1000

EXPOSE 7860

CMD ["sh", "-c", "uvicorn backend.main:app --host 0.0.0.0 --port ${PORT:-7860} --workers 1 --limit-concurrency 32"]
