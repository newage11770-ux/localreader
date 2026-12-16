"""Self-hosted Piper ONNX neural TTS backup engine tuned for strict 512 MB RAM containers."""

from __future__ import annotations

import asyncio
import ctypes
import gc
import importlib.util
import io
import json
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

# Auto-unload ONNX model after short idle so container RSS returns to baseline (~65-80 MB)
IDLE_UNLOAD_SECONDS = float(os.environ.get("LOCALREADER_PIPER_IDLE_SEC", "120"))


def trim_process_memory() -> None:
    """Run Python GC and nudge Linux glibc malloc_trim(0) to return freed pages to OS cgroup."""
    gc.collect()
    if os.name == "posix":
        try:
            libc = ctypes.CDLL("libc.so.6")
            libc.malloc_trim(0)
        except Exception:
            pass


def _is_piper_package_installed() -> bool:
    """Zero-RAM check via find_spec (never imports onnxruntime/numpy at server startup)."""
    return (
        importlib.util.find_spec("piper_tts") is not None
        or importlib.util.find_spec("piper") is not None
    )


def _import_piper_symbols():
    """Lazily import PiperVoice and PiperConfig only on first actual Piper synthesis."""
    for mod_name in ("piper_tts", "piper"):
        try:
            mod = __import__(mod_name, fromlist=["PiperVoice"])
            voice_cls = getattr(mod, "PiperVoice", None)
            if voice_cls is None:
                continue
            cfg_cls = None
            try:
                cfg_mod = __import__(f"{mod_name}.config", fromlist=["PiperConfig"])
                cfg_cls = getattr(cfg_mod, "PiperConfig", None)
            except Exception:
                pass
            return voice_cls, cfg_cls
        except Exception:
            continue
    return None, None


def _get_models_dir() -> Path:
    env_dir = (os.environ.get("LOCALREADER_PIPER_DIR") or "").strip()
    if env_dir:
        return Path(env_dir)
    for candidate in (Path("/app/models/piper"), ROOT_DIR / "models" / "piper"):
        if candidate.exists():
            return candidate
    return ROOT_DIR / "models" / "piper"


def _build_low_mem_ort_session(onnx_path: Path):
    """Create a strict low-memory single-thread ONNX Runtime CPU session for 512 MB RAM."""
    import onnxruntime

    opts = onnxruntime.SessionOptions()
    opts.enable_cpu_mem_arena = False
    opts.enable_mem_pattern = False
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    opts.execution_mode = onnxruntime.ExecutionMode.ORT_SEQUENTIAL
    opts.graph_optimization_level = onnxruntime.GraphOptimizationLevel.ORT_ENABLE_BASIC
    try:
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        opts.add_session_config_entry("session.inter_op.allow_spinning", "0")
    except Exception:
        pass

    return onnxruntime.InferenceSession(
        str(onnx_path),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )


class PiperBackupEngine:
    """
    Ultra-low-memory self-hosted Piper ONNX neural engine:
    - Zero startup RAM overhead (lazy imports only on first use)
    - Strict Semaphore(1) synthesis serialization
    - At most 1 ONNX voice model resident in RAM at a time
    - Automatic idle eviction + gc.collect() + glibc malloc_trim(0)
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._synth_semaphore = asyncio.Semaphore(1)
        self._current_model_name: str | None = None
        self._current_voice: Any = None
        self._unload_timer: threading.Timer | None = None
        self._pkg_installed = _is_piper_package_installed()

    def available_models(self) -> list[dict[str, str]]:
        if not self._pkg_installed:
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

    def loaded_model_name(self) -> str | None:
        return self._current_model_name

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

    def _evict_locked(self) -> None:
        if self._unload_timer is not None:
            self._unload_timer.cancel()
            self._unload_timer = None
        if self._current_voice is not None:
            self._current_voice = None
            self._current_model_name = None
            trim_process_memory()

    def unload_now(self) -> None:
        with self._lock:
            self._evict_locked()

    def _schedule_idle_unload_locked(self) -> None:
        if self._unload_timer is not None:
            self._unload_timer.cancel()
            self._unload_timer = None
        if IDLE_UNLOAD_SECONDS > 0:
            t = threading.Timer(IDLE_UNLOAD_SECONDS, self.unload_now)
            t.daemon = True
            t.start()
            self._unload_timer = t

    def _load_voice_locked(self, model_name: str):
        if self._current_model_name == model_name and self._current_voice is not None:
            return self._current_voice

        # Strictly evict any previously loaded model BEFORE allocating a new one
        if self._current_voice is not None:
            self._evict_locked()

        voice_cls, cfg_cls = _import_piper_symbols()
        if voice_cls is None:
            raise RuntimeError("piper-tts package is not installed.")

        models_dir = _get_models_dir()
        onnx_path = models_dir / f"{model_name}.onnx"
        json_path = models_dir / f"{model_name}.onnx.json"
        if not onnx_path.exists():
            raise FileNotFoundError(f"Piper model missing: {onnx_path}")

        if cfg_cls is not None and json_path.exists():
            config_dict = json.loads(json_path.read_text(encoding="utf-8"))
            session = _build_low_mem_ort_session(onnx_path)
            voice = voice_cls(
                session=session,
                config=cfg_cls.from_dict(config_dict),
            )
        elif json_path.exists():
            voice = voice_cls.load(str(onnx_path), config_path=str(json_path))
        else:
            voice = voice_cls.load(str(onnx_path))

        self._current_model_name = model_name
        self._current_voice = voice
        return voice

    def _synthesize_sync(self, text: str, model_name: str) -> tuple[bytes, list[dict[str, Any]]]:
        with self._lock:
            voice = self._load_voice_locked(model_name)
            buf = io.BytesIO()
            with wave.open(buf, "wb") as wf:
                if hasattr(voice, "synthesize_wav"):
                    voice.synthesize_wav(text, wf)
                else:
                    voice.synthesize(text, wf)

            wav_bytes = buf.getvalue()
            buf.close()
            self._schedule_idle_unload_locked()

        if len(wav_bytes) <= 44:
            raise RuntimeError("Piper produced empty WAV audio.")

        # Reclaim intermediate numpy/ONNX buffers right after each chunk
        trim_process_memory()

        # Compute exact WAV duration for smooth character-weighted word boundaries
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
        """Synthesize WAV audio + estimated WordBoundary timings serialized via Semaphore(1)."""
        model_name = self.pick_model_for_voice(requested_voice)
        if not model_name:
            raise RuntimeError("No self-hosted Piper ONNX voice models are installed.")

        async with self._synth_semaphore:
            wav_bytes, boundaries = await asyncio.to_thread(
                self._synthesize_sync, text, model_name
            )
            return wav_bytes, boundaries, model_name


piper_backup = PiperBackupEngine()
