"""FastAPI backend server for LocalReader — Studio-grade local TTS reader."""

from __future__ import annotations

import asyncio
import ipaddress
import os
import re
import tempfile
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from .disk_cache import shared_disk_cache
from .guardrails import (
    EXPORT_MAX_WORDS,
    MAX_UPLOAD_MB,
    chunk_rate_limiter,
    enforce_export_word_limit,
    enforce_upload_size,
    export_rate_limiter,
    get_client_ip,
    upload_rate_limiter,
)
from .network_utils import generate_qr_png_bytes, get_network_info
from .pdf_extractor import extract_document
from .piper_fallback import piper_backup, trim_process_memory
from .supabase_auth import get_public_auth_config, is_auth_enabled, supabase_auth
from .tts_engine import (
    DEFAULT_VOICE,
    close_edge_connector,
    export_full_mp3,
    get_available_voices,
    get_cached_audio_entry,
    synthesize_chunk,
)


ROOT_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = ROOT_DIR / "frontend"
IS_DOCKER = (
    os.environ.get("LOCALREADER_DOCKER") == "1"
    or Path("/.dockerenv").exists()
    or bool(os.environ.get("SPACE_ID"))
)
DEFAULT_PORT = int(
    os.environ.get("LOCALREADER_PORT")
    or os.environ.get("PORT")
    or ("7860" if IS_DOCKER else "8765")
)


def _resolve_exports_dir() -> Path:
    """Use /tmp in Docker / Hugging Face Spaces (non-root UID 1000 safe) and local temp otherwise."""
    target = (
        Path("/tmp/localreader_exports")
        if IS_DOCKER
        else Path(tempfile.gettempdir()) / "localreader_exports"
    )
    try:
        target.mkdir(parents=True, exist_ok=True)
        return target
    except OSError:
        fallback = Path(tempfile.gettempdir())
        fallback.mkdir(parents=True, exist_ok=True)
        return fallback


EXPORTS_DIR = _resolve_exports_dir()


def _is_local_or_private_host(hostname: str) -> bool:
    h = (hostname or "").strip().lower().strip("[]")
    if not h or h in ("localhost", "127.0.0.1", "0.0.0.0", "::1") or h.endswith(".local"):
        return True
    try:
        ip = ipaddress.ip_address(h)
        return ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_unspecified
    except ValueError:
        return False


def _detect_public_url(request: Request | None = None) -> str | None:
    """Return the public HTTPS URL when hosted on Render, Railway, HF Spaces, Fly, or any domain."""
    for env_key in ("SPACE_HOST", "RENDER_EXTERNAL_URL", "RAILWAY_PUBLIC_DOMAIN"):
        val = (os.environ.get(env_key) or "").strip()
        if val:
            return val.rstrip("/") if val.startswith("http") else f"https://{val.rstrip('/')}"

    if request is not None:
        host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or "").strip()
        hostname = host.split(":")[0].lower()
        if host and not _is_local_or_private_host(hostname):
            proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "https").split(",")[0].strip()
            return f"{proto}://{host}".rstrip("/")
    return None


class TTSChunkRequest(BaseModel):
    text: str = Field(..., min_length=1, description="Exact verbatim text chunk to synthesize")
    voice: str = Field(default=DEFAULT_VOICE, description="Microsoft Edge Neural voice ShortName")
    rate: str = Field(default="+0%", description="Speech rate string, e.g., +0%, +25%, -15%")
    chunk_index: int = Field(default=0, ge=0)


class TTSExportRequest(BaseModel):
    text: str = Field(..., min_length=1, description="Full verbatim text to export as MP3")
    voice: str = Field(default=DEFAULT_VOICE)
    speed: float = Field(default=1.0, ge=0.5, le=2.5)
    skip_markdown: bool = Field(default=False)
    filename: str = Field(default="LocalReader_Audio.mp3")


@asynccontextmanager
async def lifespan(_app: FastAPI):
    public_url = _detect_public_url()
    print("\n" + "=" * 64)
    print("  LocalReader Studio TTS Server")
    print("=" * 64)
    if IS_DOCKER:
        print(f"  Mode        : Docker / Cloud (port {DEFAULT_PORT})")
        if public_url:
            print(f"  Public URL  : {public_url}")
        print(f"  Exports Dir : {EXPORTS_DIR}")
    else:
        net = get_network_info(port=DEFAULT_PORT)
        print(f"  PC Desktop  : http://127.0.0.1:{DEFAULT_PORT}")
        print(f"  iPhone Wi-Fi: {net['url']}")
        print("-" * 64)
        print("  If your iPhone cannot connect over Wi-Fi, run in PowerShell (Admin):")
        print(f"  {net['firewall_command']}")
    print(
        f"  Auth Gate   : {'Supabase Google OAuth (Enabled)' if is_auth_enabled() else 'Disabled (Local PC bypass)'}"
    )
    print("=" * 64 + "\n")
    try:
        yield
    finally:
        await close_edge_connector()
        await supabase_auth.aclose()


app = FastAPI(
    title="LocalReader Studio TTS",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-TTS-Engine", "X-TTS-Ms"],
)


def _read_rss_mb() -> float | None:
    """Read current process RSS in MB on Linux (/proc/self/status) for 512 MB monitoring."""
    proc_status = Path("/proc/self/status")
    if proc_status.exists():
        try:
            for line in proc_status.read_text(encoding="utf-8").splitlines():
                if line.startswith("VmRSS:"):
                    kb = int(line.split()[1])
                    return round(kb / 1024.0, 1)
        except Exception:
            pass
    return None


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "app": "LocalReader",
        "version": "1.3.1",
        "auth_enabled": is_auth_enabled(),
        "rss_mb": _read_rss_mb(),
        "piper_backup_available": piper_backup.is_available(),
        "piper_models": [m["model"] for m in piper_backup.available_models()],
        "piper_loaded_model": piper_backup.loaded_model_name(),
        "cache": shared_disk_cache.stats(),
        "limits": {
            "max_upload_mb": MAX_UPLOAD_MB,
            "export_max_words": EXPORT_MAX_WORDS,
        },
    }


@app.get("/api/auth/config")
async def auth_config() -> dict[str, Any]:
    return get_public_auth_config()


@app.post("/api/auth/register")
async def auth_register(request: Request) -> dict[str, Any]:
    return await supabase_auth.register_user(request)


@app.get("/api/admin/stats")
async def admin_stats(request: Request) -> dict[str, Any]:
    await supabase_auth.require_admin(request)
    stats = await supabase_auth.get_admin_stats()
    return {
        **stats,
        "server": {
            "rss_mb": _read_rss_mb(),
            "cache": shared_disk_cache.stats(),
            "piper_models": [m["model"] for m in piper_backup.available_models()],
            "piper_loaded_model": piper_backup.loaded_model_name(),
        },
    }


@app.get("/api/admin/export-csv")
async def admin_export_csv(request: Request) -> Response:
    await supabase_auth.require_admin(request)
    csv_text = await supabase_auth.build_admin_csv()
    return Response(
        content="\ufeff" + csv_text,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": 'attachment; filename="localreader_beta_users.csv"',
            "Cache-Control": "no-store",
        },
    )


@app.get("/api/voices")
async def list_voices(refresh: bool = Query(default=False)) -> dict[str, Any]:
    return await get_available_voices(force_refresh=refresh)


@app.post("/api/tts/chunk")
async def tts_chunk(req: TTSChunkRequest, request: Request, response: Response) -> dict[str, Any]:
    t0 = time.perf_counter()
    user = await supabase_auth.require_beta_access(request)
    chunk_rate_limiter.check(get_client_ip(request))
    try:
        result = await synthesize_chunk(
            text=req.text,
            voice=req.voice,
            rate=req.rate,
        )
        elapsed_ms = int(round((time.perf_counter() - t0) * 1000))
        provider = result.get("provider", "none")
        if result.get("cached"):
            engine_tag = "cache"
        elif provider == "edge-tts":
            engine_tag = "edge"
        elif provider in ("piper", "piper-backup"):
            engine_tag = "piper"
        else:
            engine_tag = "none"

        response.headers["X-TTS-Engine"] = engine_tag
        response.headers["X-TTS-Ms"] = str(elapsed_ms)

        if not result.get("empty"):
            # Strictly fire-and-forget async task so Supabase never blocks audio delivery
            supabase_auth.schedule_usage_increment(user, chunks=1)

        print(
            f"[TTS] chunk={req.chunk_index} engine={engine_tag} ms={elapsed_ms} "
            f"chars={len(req.text)} voice={req.voice} provider={provider}",
            flush=True,
        )
        return {
            **result,
            "engine": engine_tag,
            "synth_ms": elapsed_ms,
            "chunk_index": req.chunk_index,
            "voice": req.voice,
        }
    except (TimeoutError, asyncio.TimeoutError) as exc:
        raise HTTPException(
            status_code=504,
            detail="Server busy synthesizing audio — please retry in a moment.",
        ) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/tts/audio/{audio_id}")
async def tts_audio_stream(audio_id: str, request: Request) -> Response:
    """
    Serve synthesized MP3/WAV bytes over HTTP with full RFC 7233 Range / 206 Partial Content
    support for rock-solid iOS Safari AVPlayer & Android MediaPlayer playback.
    """
    if not re.fullmatch(r"[a-f0-9]{16,64}", audio_id):
        raise HTTPException(status_code=400, detail="Invalid audio ID.")

    entry = get_cached_audio_entry(audio_id)
    if entry is None:
        raise HTTPException(status_code=404, detail="Audio chunk expired or not found.")

    data, media_type = entry
    total = len(data)
    range_header = request.headers.get("range")
    base_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600",
    }

    if range_header:
        m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
        if m:
            start_s, end_s = m.group(1), m.group(2)
            if start_s == "" and end_s != "":
                suffix = int(end_s)
                start = max(0, total - suffix)
                end = total - 1
            else:
                start = int(start_s) if start_s else 0
                end = int(end_s) if end_s else total - 1

            if start >= total or start > end:
                return Response(
                    status_code=416,
                    headers={**base_headers, "Content-Range": f"bytes */{total}"},
                )

            end = min(end, total - 1)
            chunk = data[start : end + 1]
            return Response(
                content=chunk,
                status_code=206,
                media_type=media_type,
                headers={
                    **base_headers,
                    "Content-Range": f"bytes {start}-{end}/{total}",
                    "Content-Length": str(len(chunk)),
                },
            )

    return Response(
        content=data,
        status_code=200,
        media_type=media_type,
        headers={
            **base_headers,
            "Content-Length": str(total),
        },
    )


def _safe_unlink(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


@app.post("/api/tts/export")
async def tts_export(req: TTSExportRequest, request: Request) -> FileResponse:
    await supabase_auth.require_beta_access(request)
    export_rate_limiter.check(get_client_ip(request))
    word_count = len([w for w in re.split(r"\s+", req.text.strip()) if w])
    enforce_export_word_limit(word_count)
    try:
        mp3_bytes = await export_full_mp3(
            text=req.text,
            voice=req.voice,
            speed=req.speed,
            skip_markdown=req.skip_markdown,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    safe_name = re.sub(r"[^a-zA-Z0-9._ -]+", "_", req.filename.strip() or "LocalReader_Audio.mp3")
    if not safe_name.lower().endswith(".mp3"):
        safe_name = f"{safe_name}.mp3"

    EXPORTS_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = EXPORTS_DIR / f"export_{uuid.uuid4().hex}.mp3"
    tmp_path.write_bytes(mp3_bytes)
    del mp3_bytes
    trim_process_memory()

    return FileResponse(
        path=tmp_path,
        media_type="audio/mpeg",
        filename=safe_name,
        headers={
            "Content-Disposition": f'attachment; filename="{safe_name}"',
            "Cache-Control": "no-store",
        },
        background=BackgroundTask(_safe_unlink, tmp_path),
    )


@app.post("/api/extract")
async def extract_file(request: Request, file: UploadFile = File(...)) -> dict[str, Any]:
    user = await supabase_auth.require_beta_access(request)
    upload_rate_limiter.check(get_client_ip(request))
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    enforce_upload_size(len(content))
    try:
        result = extract_document(file.filename or "document.txt", content)
        supabase_auth.schedule_usage_increment(user, docs=1)
        return result
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to read file: {exc}") from exc
    finally:
        del content
        trim_process_memory()


@app.get("/api/network-info")
async def network_info(
    request: Request,
    port: int | None = Query(default=None, ge=1, le=65535),
) -> dict[str, Any]:
    effective_port = port or request.url.port or DEFAULT_PORT
    return get_network_info(port=effective_port, public_url=_detect_public_url(request))


@app.get("/api/network-info/qr.png")
async def network_qr_png(
    request: Request,
    url: str | None = Query(default=None),
    port: int | None = Query(default=None, ge=1, le=65535),
) -> Response:
    effective_port = port or request.url.port or DEFAULT_PORT
    target = (
        url.strip()
        if url
        else get_network_info(port=effective_port, public_url=_detect_public_url(request))["url"]
    )
    png_bytes = generate_qr_png_bytes(target)
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


# PWA & Root Frontend routes
@app.get("/", include_in_schema=False)
async def serve_index() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "index.html",
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/admin", include_in_schema=False)
@app.get("/admin/", include_in_schema=False)
async def serve_admin() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "admin.html",
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/manifest.json", include_in_schema=False)
async def serve_manifest() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "manifest.json",
        media_type="application/manifest+json",
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/sw.js", include_in_schema=False)
async def serve_sw() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "sw.js",
        media_type="application/javascript; charset=utf-8",
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/apple-touch-icon.png", include_in_schema=False)
@app.get("/apple-touch-icon-precomposed.png", include_in_schema=False)
async def serve_apple_touch_icon() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "icons" / "apple-touch-icon.png",
        media_type="image/png",
    )


@app.get("/favicon.svg", include_in_schema=False)
async def serve_favicon_svg() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "icons" / "favicon.svg",
        media_type="image/svg+xml",
    )


# Mount static frontend asset directories
if (FRONTEND_DIR / "css").exists():
    app.mount("/css", StaticFiles(directory=FRONTEND_DIR / "css"), name="css")
if (FRONTEND_DIR / "js").exists():
    app.mount("/js", StaticFiles(directory=FRONTEND_DIR / "js"), name="js")
if (FRONTEND_DIR / "icons").exists():
    app.mount("/icons", StaticFiles(directory=FRONTEND_DIR / "icons"), name="icons")


def run() -> None:
    uvicorn.run(
        "backend.main:app",
        host="0.0.0.0",
        port=DEFAULT_PORT,
        reload=False,
        log_level="info",
    )


if __name__ == "__main__":
    run()
