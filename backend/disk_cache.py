"""Shared disk-backed LRU cache for synthesized TTS chunks across all students."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Any


def _resolve_cache_dir() -> Path:
    custom = (os.environ.get("LOCALREADER_CACHE_DIR") or "").strip()
    if custom:
        target = Path(custom)
    elif os.environ.get("LOCALREADER_DOCKER") == "1" or Path("/.dockerenv").exists():
        target = Path("/tmp/localreader_cache")
    else:
        target = Path(tempfile.gettempdir()) / "localreader_cache"

    try:
        target.mkdir(parents=True, exist_ok=True)
        return target
    except OSError:
        fallback = Path(tempfile.gettempdir()) / "localreader_cache"
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


class SharedDiskTTSCache:
    """
    Atomic, thread-safe shared disk cache keyed by audio_id.
    When Student #1 plays a lecture handout chunk, Students #2..#50 receive
    instant 0ms cached audio with zero upstream Microsoft TTS calls.
    """

    def __init__(
        self,
        cache_dir: Path | None = None,
        max_bytes: int | None = None,
        max_entries: int | None = None,
    ) -> None:
        self.cache_dir = cache_dir or _resolve_cache_dir()
        mb_env = int(os.environ.get("LOCALREADER_CACHE_MB", "40"))
        entries_env = int(os.environ.get("LOCALREADER_CACHE_MAX_ENTRIES", "300"))
        self.max_bytes = max_bytes if max_bytes is not None else max(8, mb_env) * 1024 * 1024
        self.max_entries = max(25, max_entries if max_entries is not None else entries_env)
        self._lock = threading.Lock()
        self.hits = 0
        self.misses = 0

    def _bin_path(self, audio_id: str) -> Path:
        return self.cache_dir / f"{audio_id}.bin"

    def _meta_path(self, audio_id: str) -> Path:
        return self.cache_dir / f"{audio_id}.json"

    def get_chunk(self, audio_id: str) -> tuple[bytes, dict[str, Any]] | None:
        """Return (audio_bytes, metadata) on hit, or None on miss."""
        bp = self._bin_path(audio_id)
        mp = self._meta_path(audio_id)
        if not bp.exists() or not mp.exists():
            with self._lock:
                self.misses += 1
            return None

        try:
            audio_bytes = bp.read_bytes()
            meta = json.loads(mp.read_text(encoding="utf-8"))
            if not audio_bytes:
                return None
            # Touch mtime for LRU eviction ordering
            now = time.time()
            try:
                os.utime(bp, (now, now))
                os.utime(mp, (now, now))
            except OSError:
                pass
            with self._lock:
                self.hits += 1
            return audio_bytes, meta
        except Exception:
            with self._lock:
                self.misses += 1
            return None

    def get_audio_bytes_and_mime(self, audio_id: str) -> tuple[bytes, str] | None:
        """Fast lookup for GET /api/tts/audio/{audio_id}."""
        bp = self._bin_path(audio_id)
        if not bp.exists():
            return None
        try:
            data = bp.read_bytes()
            if not data:
                return None
            mime = "audio/mpeg"
            mp = self._meta_path(audio_id)
            if mp.exists():
                try:
                    meta = json.loads(mp.read_text(encoding="utf-8"))
                    mime = meta.get("mime_type") or mime
                except Exception:
                    pass
            return data, mime
        except OSError:
            return None

    def put_chunk(self, audio_id: str, audio_bytes: bytes, meta: dict[str, Any]) -> None:
        """Atomically store audio bytes and metadata on disk, pruning oldest files if needed."""
        if not audio_bytes:
            return
        bp = self._bin_path(audio_id)
        mp = self._meta_path(audio_id)
        tmp_b = self.cache_dir / f".{audio_id}.{os.getpid()}.{threading.get_ident()}.bin.tmp"
        tmp_m = self.cache_dir / f".{audio_id}.{os.getpid()}.{threading.get_ident()}.json.tmp"
        try:
            tmp_b.write_bytes(audio_bytes)
            tmp_m.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp_b, bp)
            os.replace(tmp_m, mp)
        except OSError:
            for p in (tmp_b, tmp_m):
                try:
                    p.unlink(missing_ok=True)
                except OSError:
                    pass
            return

        self._prune_if_needed()

    def _prune_if_needed(self) -> None:
        with self._lock:
            try:
                bins = list(self.cache_dir.glob("*.bin"))
            except OSError:
                return

            if len(bins) <= self.max_entries:
                total_size = 0
                for p in bins:
                    try:
                        total_size += p.stat().st_size
                    except OSError:
                        pass
                if total_size <= self.max_bytes:
                    return

            # Sort oldest accessed first and trim down to 80% of budget
            entries: list[tuple[float, int, Path]] = []
            total_size = 0
            for p in bins:
                try:
                    st = p.stat()
                    entries.append((st.st_mtime, st.st_size, p))
                    total_size += st.st_size
                except OSError:
                    continue

            entries.sort(key=lambda x: x[0])
            target_bytes = int(self.max_bytes * 0.8)
            target_count = int(self.max_entries * 0.85)
            remaining = len(entries)

            for _mtime, size, bp in entries:
                if remaining <= target_count and total_size <= target_bytes:
                    break
                mp = self._meta_path(bp.stem)
                try:
                    bp.unlink(missing_ok=True)
                except OSError:
                    pass
                try:
                    mp.unlink(missing_ok=True)
                except OSError:
                    pass
                total_size = max(0, total_size - size)
                remaining -= 1

    def stats(self) -> dict[str, Any]:
        try:
            bins = list(self.cache_dir.glob("*.bin"))
            size_bytes = sum(p.stat().st_size for p in bins if p.exists())
        except OSError:
            bins = []
            size_bytes = 0
        return {
            "cache_dir": str(self.cache_dir),
            "cached_chunks": len(bins),
            "cached_mb": round(size_bytes / (1024 * 1024), 2),
            "hits": self.hits,
            "misses": self.misses,
        }


shared_disk_cache = SharedDiskTTSCache()
