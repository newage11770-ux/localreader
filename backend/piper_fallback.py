"""Self-hosted Piper ONNX neural TTS backup engine tuned for Render Free (0.1 vCPU / 512 MB)."""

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

PIPER_PRIMARY_MODEL = "en_US-ryan-low"
PIPER_SYNTH_TIMEOUT_SEC = float(os.environ.get("LOCALREADER_PIPER_TIMEOUT_SEC", "40"))
PIPER_SUBCHUNK_MAX_CHARS = 120
IDLE_UNLOAD_SECONDS = float(os.environ.get("LOCALREADER_PIPER_IDLE_SEC", "120"))

PIPER_VOICES_CATALOG: list[dict[str, str]] = [
    {
        "id": f"piper:{PIPER_PRIMARY_MODEL}",
        "model": PIPER_PRIMARY_MODEL,
        "display_name": "Ryan Backup (Server CPU · Slower)",
        "description": "Self-hosted CPU backup · Unblockable, slower on free tier",
        "locale": "en-US",
        "gender": "Male",
        "flag": "⚡",
    },
]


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
    """Create an ultra-low-memory single-thread ONNX Runtime CPU session (<200 MB peak RSS)."""
    import onnxruntime

    opts = onnxruntime.SessionOptions()
    opts.enable_cpu_mem_arena = False
    opts.enable_mem_pattern = False
    opts.enable_mem_reuse = True
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    opts.execution_mode = onnxruntime.ExecutionMode.ORT_SEQUENTIAL
    # ORT_DISABLE_ALL avoids cloning model weights during graph optimization (~80-120 MB lower peak!)
    opts.graph_optimization_level = onnxruntime.GraphOptimizationLevel.ORT_DISABLE_ALL
    try:
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        opts.add_session_config_entry("session.inter_op.allow_spinning", "0")
        opts.add_session_config_entry("session.set_denormal_as_zero", "1")
    except Exception:
        pass

    return onnxruntime.InferenceSession(
        str(onnx_path),
        sess_options=opts,
        providers=["CPUExecutionProvider"],
    )


def _split_short_segments(text: str, max_chars: int = PIPER_SUBCHUNK_MAX_CHARS) -> list[str]:
    """
    Break any text into <=145-char sentence/clause sub-pieces so VITS vocoder
    activation tensors stay tiny and peak RSS never spikes even on fallback chunks.
    """
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned:
        return []
    if len(cleaned) <= max_chars:
        return [cleaned]

    sentences = re.split(r"(?<=[.!?…])\s+", cleaned)
    segments: list[str] = []
    buf = ""

    def flush() -> None:
        nonlocal buf
        if buf.strip():
            segments.append(buf.strip())
        buf = ""

    for sent in sentences:
        sent = sent.strip()
        if not sent:
            continue
        if len(sent) > max_chars:
            flush()
            # Split long sentence along clauses or words
            words = sent.split()
            piece = ""
            for w in words:
                cand = f"{piece} {w}".strip()
                if len(cand) > max_chars and piece:
                    segments.append(piece)
                    piece = w
                else:
                    piece = cand
            if piece:
                segments.append(piece)
            continue

        cand = f"{buf} {sent}".strip()
        if len(cand) > max_chars and buf:
            flush()
            buf = sent
        else:
            buf = cand

    flush()
    return segments


class PiperBackupEngine:
    """
    Single-model ultra-low-memory self-hosted Piper ONNX backup engine:
    - Only ONE lightweight low-footprint model (en_US-ryan-low) — zero model swapping!
    - Zero startup RAM overhead (lazy imports only on first use)
    - Strict Semaphore(1) synthesis serialization & 40s synthesis timeout
    - Internal <=145-char sub-chunking caps peak vocoder tensor RAM under ~200 MB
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

    def pick_model_for_voice(self, _requested_voice: str = "") -> str | None:
        avail = self.available_models()
        return avail[0]["model"] if avail else None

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
        segments = _split_short_segments(text, PIPER_SUBCHUNK_MAX_CHARS)
        if not segments:
            raise RuntimeError("No speakable text provided to Piper.")

        pcm_parts: list[bytes] = []
        sample_rate = 16000
        sampwidth = 2
        nchannels = 1

        with self._lock:
            voice = self._load_voice_locked(model_name)
            for seg in segments:
                seg_buf = io.BytesIO()
                with wave.open(seg_buf, "wb") as wf:
                    if hasattr(voice, "synthesize_wav"):
                        voice.synthesize_wav(seg, wf)
                    else:
                        voice.synthesize(seg, wf)
                raw_seg = seg_buf.getvalue()
                seg_buf.close()

                with wave.open(io.BytesIO(raw_seg), "rb") as rf:
                    sample_rate = rf.getframerate() or sample_rate
                    sampwidth = rf.getsampwidth() or sampwidth
                    nchannels = rf.getnchannels() or nchannels
                    pcm_parts.append(rf.readframes(rf.getnframes()))
                del raw_seg
                gc.collect()

            self._schedule_idle_unload_locked()

        all_pcm = b"".join(pcm_parts)
        del pcm_parts
        if not all_pcm:
            raise RuntimeError("Piper produced empty WAV audio.")

        out_buf = io.BytesIO()
        with wave.open(out_buf, "wb") as out_wf:
            out_wf.setnchannels(nchannels)
            out_wf.setsampwidth(sampwidth)
            out_wf.setframerate(sample_rate)
            out_wf.writeframes(all_pcm)
        wav_bytes = out_buf.getvalue()
        out_buf.close()

        total_frames = len(all_pcm) // max(1, sampwidth * nchannels)
        duration_ms = (total_frames / float(sample_rate)) * 1000.0
        del all_pcm
        trim_process_memory()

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
        self, text: str, requested_voice: str = ""
    ) -> tuple[bytes, list[dict[str, Any]], str]:
        """Synthesize WAV audio + WordBoundary timings serialized via Semaphore(1) with 40s timeout."""
        model_name = self.pick_model_for_voice(requested_voice)
        if not model_name:
            raise RuntimeError("No self-hosted Piper ONNX voice model is installed.")

        async with self._synth_semaphore:
            wav_bytes, boundaries = await asyncio.wait_for(
                asyncio.to_thread(self._synthesize_sync, text, model_name),
                timeout=PIPER_SYNTH_TIMEOUT_SEC,
            )
            return wav_bytes, boundaries, model_name


piper_backup = PiperBackupEngine()
