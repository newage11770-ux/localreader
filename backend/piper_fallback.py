"""Self-hosted Piper ONNX neural TTS backup engine (zero API limits, zero IP blocks)."""

from __future__ import annotations

import asyncio
import io
import os
from pathlib import Path
import re
import threading
from typing import Any
import wave


ROOT_DIR = Path(__file__).resolve().parent.parent

PIPER_VOICES_CATALOG: list[dict[str, str]] = [
    {
        "id": "piper:en_US-ryan-medium",
        "model": "en_US-ryan-medium",
        "display_name": "Ryan Self-Hosted (US · Unblockable)",
        "description": "Self-hosted CPU neural male · Zero limits",
        "locale": "en-US",
        "gender": "Male",
        "flag": "⚡",
    },
    {
        "id": "piper:en_US-lessac-medium",
        "model": "en_US-lessac-medium",
        "display_name": "Lessac Self-Hosted (US · Unblockable)",
        "description": "Self-hosted CPU neural female · Zero limits",
        "locale": "en-US",
        "gender": "Female",
        "flag": "⚡",
    },
]

_FEMALE_VOICE_HINTS = (
    "ava",
    "sonia",
    "ezinne",
    "emma",
    "jenny",
    "aria",
    "michelle",
    "ana",
    "libby",
    "maisie",
    "natasha",
    "clara",
    "neerja",
    "female",
    "lessac",
    "amy",
    "alba",
)


def _import_piper_voice_cls():
    """Import PiperVoice compatibly across piper-tts 1.2..1.9+."""
    for mod_name in ("piper_tts", "piper"):
        try:
            mod = __import__(mod_name, fromlist=["PiperVoice"])
            cls = getattr(mod, "PiperVoice", None)
            if cls is not None:
                return cls
        except Exception:
            continue
    return None


def _get_models_dir() -> Path:
    env_dir = (os.environ.get("LOCALREADER_PIPER_DIR") or "").strip()
    if env_dir:
        return Path(env_dir)
    for candidate in (Path("/app/models/piper"), ROOT_DIR / "models" / "piper"):
        if candidate.exists():
            return candidate
    return ROOT_DIR / "models" / "piper"


class PiperBackupEngine:
    """Thread-safe lazy loader & synthesizer for self-hosted Piper ONNX neural voices."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loaded: dict[str, Any] = {}
        self._voice_cls = _import_piper_voice_cls()

    def available_models(self) -> list[dict[str, str]]:
        if self._voice_cls is None:
            return []
        models_dir = _get_models_dir()
        if not models_dir.exists():
            return []
        found: list[dict[str, str]] = []
        for entry in PIPER_VOICES_CATALOG:
            onnx_path = models_dir / f"{entry['model']}.onnx"
            if onnx_path.exists() and onnx_path.stat().st_size > 1_000_000:
                found.append(entry)
        return found

    def is_available(self) -> bool:
        return len(self.available_models()) > 0

    def pick_model_for_voice(self, requested_voice: str) -> str | None:
        avail = self.available_models()
        if not avail:
            return None
        avail_names = {m["model"] for m in avail}

        if requested_voice.startswith("piper:"):
            target = requested_voice.split(":", 1)[1].strip()
            if target in avail_names:
                return target

        lower = (requested_voice or "").lower()
        wants_female = any(h in lower for h in _FEMALE_VOICE_HINTS)
        preferred = "en_US-lessac-medium" if wants_female else "en_US-ryan-medium"
        if preferred in avail_names:
            return preferred
        return avail[0]["model"]

    def _load_voice(self, model_name: str):
        with self._lock:
            if model_name in self._loaded:
                return self._loaded[model_name]

            if self._voice_cls is None:
                raise RuntimeError("piper-tts package is not installed.")

            models_dir = _get_models_dir()
            onnx_path = models_dir / f"{model_name}.onnx"
            json_path = models_dir / f"{model_name}.onnx.json"
            if not onnx_path.exists():
                raise FileNotFoundError(f"Piper model missing: {onnx_path}")

            if json_path.exists():
                voice = self._voice_cls.load(str(onnx_path), config_path=str(json_path))
            else:
                voice = self._voice_cls.load(str(onnx_path))

            self._loaded[model_name] = voice
            return voice

    def _synthesize_sync(self, text: str, model_name: str) -> tuple[bytes, list[dict[str, Any]]]:
        voice = self._load_voice(model_name)
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            if hasattr(voice, "synthesize_wav"):
                voice.synthesize_wav(text, wf)
            else:
                voice.synthesize(text, wf)

        wav_bytes = buf.getvalue()
        if len(wav_bytes) <= 44:
            raise RuntimeError("Piper produced empty WAV audio.")

        # Compute exact WAV duration for smooth character-weighted word boundaries
        duration_ms = 0.0
        with wave.open(io.BytesIO(wav_bytes), "rb") as rf:
            sr = rf.getframerate() or 22050
            frames = rf.getnframes()
            duration_ms = (frames / float(sr)) * 1000.0

        words = [w for w in re.split(r"\s+", text.strip()) if w]
        boundaries: list[dict[str, Any]] = []
        if words and duration_ms > 0:
            weights = [max(2, len(re.sub(r"\W+", "", w)) or len(w)) for w in words]
            total_w = float(sum(weights) or 1)
            cursor_ms = 40.0
            usable_ms = max(120.0, duration_ms - 80.0)
            for w, wt in zip(words, weights):
                dur = (wt / total_w) * usable_ms
                boundaries.append(
                    {
                        "text": w,
                        "offset_ms": round(cursor_ms, 2),
                        "duration_ms": round(dur, 2),
                    }
                )
                cursor_ms += dur

        return wav_bytes, boundaries

    async def synthesize(
        self, text: str, requested_voice: str
    ) -> tuple[bytes, list[dict[str, Any]], str]:
        """Synthesize WAV audio + estimated WordBoundary timings on a worker thread."""
        model_name = self.pick_model_for_voice(requested_voice)
        if not model_name:
            raise RuntimeError("No self-hosted Piper ONNX voice models are installed.")

        wav_bytes, boundaries = await asyncio.to_thread(
            self._synthesize_sync, text, model_name
        )
        return wav_bytes, boundaries, model_name


piper_backup = PiperBackupEngine()
