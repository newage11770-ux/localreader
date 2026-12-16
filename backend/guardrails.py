"""Per-IP rate limiting and upload/export abuse guardrails for multi-user hosting."""

from __future__ import annotations

from collections import deque
import os
from pathlib import Path
import threading
import time
from typing import Deque

from fastapi import HTTPException, Request


IS_CLOUD_HOST = (
    os.environ.get("LOCALREADER_DOCKER") == "1"
    or Path("/.dockerenv").exists()
    or bool(os.environ.get("SPACE_ID"))
    or bool(os.environ.get("RENDER_EXTERNAL_URL"))
    or bool(os.environ.get("RAILWAY_PUBLIC_DOMAIN"))
)

# Configurable limits (generous for 50+ students while protecting shared IP & RAM)
MAX_UPLOAD_MB = int(os.environ.get("LOCALREADER_MAX_UPLOAD_MB", "15" if IS_CLOUD_HOST else "100"))
MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024

# Cloud beta export word cap protects shared server IP from bulk scraping; 0 = unlimited (local PC)
EXPORT_MAX_WORDS = int(
    os.environ.get("LOCALREADER_EXPORT_MAX_WORDS", "2500" if IS_CLOUD_HOST else "0")
)

CHUNK_RPM = int(os.environ.get("LOCALREADER_CHUNK_RPM", "90"))
UPLOAD_RPM = int(os.environ.get("LOCALREADER_UPLOAD_RPM", "15"))
EXPORT_PER_10MIN = int(os.environ.get("LOCALREADER_EXPORT_PER_10MIN", "3" if IS_CLOUD_HOST else "100"))


def get_client_ip(request: Request) -> str:
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    if xff:
        return xff.split(",")[0].strip()
    real_ip = (request.headers.get("x-real-ip") or "").strip()
    if real_ip:
        return real_ip
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


class SlidingWindowLimiter:
    """Lightweight in-memory per-IP sliding window rate limiter."""

    def __init__(self, max_requests: int, window_seconds: float, label: str) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.label = label
        self._buckets: dict[str, Deque[float]] = {}
        self._lock = threading.Lock()

    def check(self, key: str) -> None:
        if self.max_requests <= 0:
            return
        now = time.monotonic()
        cutoff = now - self.window_seconds

        with self._lock:
            q = self._buckets.get(key)
            if q is None:
                q = deque()
                self._buckets[key] = q

            while q and q[0] < cutoff:
                q.popleft()

            if len(q) >= self.max_requests:
                retry_after = max(1, int(self.window_seconds - (now - q[0])))
                raise HTTPException(
                    status_code=429,
                    detail=(
                        f"Rate limit reached for {self.label}. "
                        f"Please wait {retry_after}s and try again."
                    ),
                    headers={"Retry-After": str(retry_after)},
                )

            q.append(now)

            # Periodic tidy of stale IPs if map grows large
            if len(self._buckets) > 2000:
                stale = [k for k, dq in self._buckets.items() if not dq or dq[-1] < cutoff]
                for k in stale:
                    del self._buckets[k]


chunk_rate_limiter = SlidingWindowLimiter(CHUNK_RPM, 60.0, "audio streaming")
upload_rate_limiter = SlidingWindowLimiter(UPLOAD_RPM, 60.0, "document uploads")
export_rate_limiter = SlidingWindowLimiter(EXPORT_PER_10MIN, 600.0, "MP3 exports")


def enforce_upload_size(content_length: int) -> None:
    if content_length > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=(
                f"File is too large ({content_length / (1024 * 1024):.1f} MB). "
                f"Maximum allowed size is {MAX_UPLOAD_MB} MB."
            ),
        )


def enforce_export_word_limit(word_count: int) -> None:
    if EXPORT_MAX_WORDS > 0 and word_count > EXPORT_MAX_WORDS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Cloud beta MP3 export is limited to {EXPORT_MAX_WORDS:,} words per file "
                f"(yours has {word_count:,} words) to keep the server fast for all students. "
                f"Live reading has zero limits!"
            ),
        )
