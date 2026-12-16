"""Lightweight Supabase Auth & PostgREST integration via httpx (zero heavy SDK bloat)."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
import csv
from datetime import datetime, timedelta, timezone
import hashlib
import io
import os
import time
from typing import Any
from urllib.parse import quote

from fastapi import HTTPException, Request
import httpx


TOKEN_CACHE_TTL_SEC = 300.0  # 5-minute TTL cache for verified JWTs
TOKEN_CACHE_MAX_SIZE = 256


def get_supabase_url() -> str:
    return (os.environ.get("SUPABASE_URL") or "").strip().rstrip("/")


def get_supabase_anon_key() -> str:
    return (os.environ.get("SUPABASE_ANON_KEY") or "").strip()


def get_supabase_service_key() -> str:
    return (os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or "").strip()


def get_admin_email() -> str:
    return (os.environ.get("ADMIN_EMAIL") or "").strip().lower()


def get_max_beta_users() -> int:
    try:
        return max(1, int(os.environ.get("MAX_BETA_USERS", "50")))
    except ValueError:
        return 50


def is_auth_enabled() -> bool:
    """Auth is enabled only when SUPABASE_URL is configured (local PC stays 100% login-free)."""
    return bool(get_supabase_url() and get_supabase_anon_key())


def is_admin_email(email: str | None) -> bool:
    admin = get_admin_email()
    return bool(admin and email and email.strip().lower() == admin)


def get_public_auth_config() -> dict[str, Any]:
    """Safe public config for the frontend — NEVER exposes SUPABASE_SERVICE_ROLE_KEY."""
    enabled = is_auth_enabled()
    return {
        "enabled": enabled,
        "supabase_url": get_supabase_url() if enabled else "",
        "supabase_anon_key": get_supabase_anon_key() if enabled else "",
        "max_beta_users": get_max_beta_users(),
    }


class SupabaseAuthManager:
    """Thin async httpx client for Supabase Auth + PostgREST with 5-minute JWT cache."""

    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._token_cache: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._register_lock = asyncio.Lock()
        self._bg_tasks: set[asyncio.Task[Any]] = set()

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(10.0, connect=6.0),
                limits=httpx.Limits(max_connections=12, max_keepalive_connections=4),
            )
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
            self._client = None

    def clear_cache(self) -> None:
        self._token_cache.clear()

    def _service_headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        svc_key = get_supabase_service_key()
        if not svc_key:
            raise HTTPException(
                status_code=500,
                detail="Server misconfigured: SUPABASE_SERVICE_ROLE_KEY is missing.",
            )
        hdrs = {
            "apikey": svc_key,
            "Authorization": f"Bearer {svc_key}",
            "Content-Type": "application/json",
        }
        if extra:
            hdrs.update(extra)
        return hdrs

    @staticmethod
    def _extract_bearer(request: Request) -> str:
        auth_header = (request.headers.get("authorization") or "").strip()
        if not auth_header.lower().startswith("bearer "):
            raise HTTPException(
                status_code=401,
                detail="Sign in with Google to use LocalReader.",
            )
        token = auth_header[7:].strip()
        if not token:
            raise HTTPException(status_code=401, detail="Missing access token.")
        return token

    @staticmethod
    def _token_key(token: str) -> str:
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def _cache_get(self, token: str) -> dict[str, Any] | None:
        key = self._token_key(token)
        entry = self._token_cache.get(key)
        if entry is None:
            return None
        if time.monotonic() > entry["expires_at"]:
            self._token_cache.pop(key, None)
            return None
        self._token_cache.move_to_end(key)
        return entry

    def _cache_set(self, token: str, entry: dict[str, Any]) -> None:
        key = self._token_key(token)
        entry["expires_at"] = time.monotonic() + TOKEN_CACHE_TTL_SEC
        self._token_cache[key] = entry
        self._token_cache.move_to_end(key)
        while len(self._token_cache) > TOKEN_CACHE_MAX_SIZE:
            self._token_cache.popitem(last=False)

    async def verify_token(self, token: str) -> dict[str, Any]:
        """Verify a Supabase JWT via GET /auth/v1/user (cached 5 min per token)."""
        cached = self._cache_get(token)
        if cached is not None:
            return cached

        supa_url = get_supabase_url()
        anon_key = get_supabase_anon_key()
        if not supa_url or not anon_key:
            raise HTTPException(status_code=500, detail="Supabase auth is not configured.")

        client = self._get_client()
        try:
            resp = await client.get(
                f"{supa_url}/auth/v1/user",
                headers={
                    "apikey": anon_key,
                    "Authorization": f"Bearer {token}",
                },
                timeout=6.0,
            )
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=503,
                detail="Authentication service temporarily unreachable. Please retry.",
            ) from exc

        if resp.status_code != 200:
            raise HTTPException(
                status_code=401,
                detail="Your sign-in session expired. Please sign in with Google again.",
            )

        raw = resp.json()
        email = (raw.get("email") or "").strip().lower()
        user_id = (raw.get("id") or "").strip()
        if not email or not user_id:
            raise HTTPException(status_code=401, detail="Invalid Google account profile.")

        meta = raw.get("user_metadata") or {}
        full_name = (
            meta.get("full_name")
            or meta.get("name")
            or email.split("@")[0]
        ).strip()
        avatar_url = (meta.get("avatar_url") or meta.get("picture") or "").strip()

        entry: dict[str, Any] = {
            "id": user_id,
            "email": email,
            "full_name": full_name,
            "avatar_url": avatar_url,
            "is_admin": is_admin_email(email),
            "approved": True if is_admin_email(email) else None,
        }
        self._cache_set(token, entry)
        return entry

    async def _find_beta_user(self, email: str) -> dict[str, Any] | None:
        supa_url = get_supabase_url()
        client = self._get_client()
        encoded = quote(email, safe="")
        resp = await client.get(
            f"{supa_url}/rest/v1/beta_users?select=id,email,full_name,avatar_url,created_at,last_active_at,chunks_played,docs_uploaded&email=eq.{encoded}&limit=1",
            headers=self._service_headers(),
        )
        if resp.status_code != 200:
            raise HTTPException(
                status_code=502,
                detail=f"Database error checking beta user (HTTP {resp.status_code}).",
            )
        rows = resp.json()
        return rows[0] if rows else None

    async def _count_table(self, table: str) -> int:
        supa_url = get_supabase_url()
        client = self._get_client()
        resp = await client.get(
            f"{supa_url}/rest/v1/{table}?select=id&limit=1",
            headers=self._service_headers({"Prefer": "count=exact"}),
        )
        if resp.status_code not in (200, 206):
            raise HTTPException(
                status_code=502,
                detail=f"Database error counting {table} (HTTP {resp.status_code}).",
            )
        cr = resp.headers.get("content-range") or ""
        # Format: "0-0/14" or "*/0"
        if "/" in cr:
            total_str = cr.rsplit("/", 1)[-1].strip()
            if total_str.isdigit():
                return int(total_str)
        rows = resp.json()
        return len(rows) if isinstance(rows, list) else 0

    async def require_beta_access(self, request: Request) -> dict[str, Any] | None:
        """
        Enforce Google auth + beta approval on protected TTS/extract/export routes.
        Returns None cleanly when SUPABASE_URL is unset (local PC bypass).
        """
        if not is_auth_enabled():
            return None

        token = self._extract_bearer(request)
        user = await self.verify_token(token)

        if user["is_admin"] or user.get("approved") is True:
            return user

        if user.get("approved") is False:
            max_beta = get_max_beta_users()
            raise HTTPException(
                status_code=403,
                detail=f"Beta is full ({max_beta}/{max_beta} spots claimed). You are on the waitlist!",
            )

        existing = await self._find_beta_user(user["email"])
        if existing is not None:
            user["approved"] = True
            self._cache_set(token, user)
            return user

        user["approved"] = False
        self._cache_set(token, user)
        raise HTTPException(
            status_code=403,
            detail="Beta access not active for this account. Please refresh to check status.",
        )

    async def require_admin(self, request: Request) -> dict[str, Any]:
        """Strictly verify Bearer JWT AND confirm user email matches ADMIN_EMAIL."""
        if not is_auth_enabled():
            raise HTTPException(
                status_code=403,
                detail="Admin dashboard requires Supabase authentication to be configured.",
            )
        token = self._extract_bearer(request)
        user = await self.verify_token(token)
        if not user["is_admin"]:
            raise HTTPException(
                status_code=403,
                detail="Forbidden: Admin access only.",
            )
        return user

    async def register_user(self, request: Request) -> dict[str, Any]:
        """
        POST /api/auth/register:
        - Existing beta_users row -> update last_active_at and allow.
        - Admin email -> always allow (and record in beta_users if space permits).
        - New student & count < MAX_BETA_USERS -> insert into beta_users and allow.
        - Otherwise -> upsert into beta_waitlist and return status='waitlisted'.
        """
        if not is_auth_enabled():
            return {
                "enabled": False,
                "status": "approved",
                "is_admin": False,
                "user": None,
                "beta_count": 0,
                "max_beta_users": get_max_beta_users(),
            }

        token = self._extract_bearer(request)
        user = await self.verify_token(token)
        max_beta = get_max_beta_users()
        supa_url = get_supabase_url()
        client = self._get_client()
        now_iso = datetime.now(timezone.utc).isoformat()

        async with self._register_lock:
            existing = await self._find_beta_user(user["email"])
            if existing is not None:
                encoded = quote(user["email"], safe="")
                await client.patch(
                    f"{supa_url}/rest/v1/beta_users?email=eq.{encoded}",
                    headers=self._service_headers(),
                    json={
                        "last_active_at": now_iso,
                        "full_name": user["full_name"] or existing.get("full_name"),
                        "avatar_url": user["avatar_url"] or existing.get("avatar_url"),
                    },
                )
                beta_count = await self._count_table("beta_users")
                user["approved"] = True
                self._cache_set(token, user)
                return {
                    "enabled": True,
                    "status": "approved",
                    "is_admin": user["is_admin"],
                    "user": {
                        "id": user["id"],
                        "email": user["email"],
                        "full_name": user["full_name"],
                        "avatar_url": user["avatar_url"],
                    },
                    "beta_count": beta_count,
                    "max_beta_users": max_beta,
                }

            beta_count = await self._count_table("beta_users")

            if user["is_admin"]:
                # Admin is always allowed even when 50/50 spots are full
                if beta_count < max_beta:
                    await client.post(
                        f"{supa_url}/rest/v1/beta_users?on_conflict=email",
                        headers=self._service_headers({"Prefer": "resolution=merge-duplicates"}),
                        json={
                            "id": user["id"],
                            "email": user["email"],
                            "full_name": user["full_name"],
                            "avatar_url": user["avatar_url"],
                            "last_active_at": now_iso,
                        },
                    )
                    beta_count += 1
                user["approved"] = True
                self._cache_set(token, user)
                return {
                    "enabled": True,
                    "status": "approved",
                    "is_admin": True,
                    "user": {
                        "id": user["id"],
                        "email": user["email"],
                        "full_name": user["full_name"],
                        "avatar_url": user["avatar_url"],
                    },
                    "beta_count": beta_count,
                    "max_beta_users": max_beta,
                }

            if beta_count < max_beta:
                ins = await client.post(
                    f"{supa_url}/rest/v1/beta_users?on_conflict=email",
                    headers=self._service_headers({"Prefer": "resolution=merge-duplicates"}),
                    json={
                        "id": user["id"],
                        "email": user["email"],
                        "full_name": user["full_name"],
                        "avatar_url": user["avatar_url"],
                        "last_active_at": now_iso,
                    },
                )
                if ins.status_code not in (200, 201, 204):
                    raise HTTPException(
                        status_code=502,
                        detail=f"Could not register beta spot (HTTP {ins.status_code}).",
                    )
                user["approved"] = True
                self._cache_set(token, user)
                return {
                    "enabled": True,
                    "status": "approved",
                    "is_admin": False,
                    "user": {
                        "id": user["id"],
                        "email": user["email"],
                        "full_name": user["full_name"],
                        "avatar_url": user["avatar_url"],
                    },
                    "beta_count": beta_count + 1,
                    "max_beta_users": max_beta,
                }

            # Beta full (50/50) -> record into beta_waitlist and block server load
            await client.post(
                f"{supa_url}/rest/v1/beta_waitlist?on_conflict=email",
                headers=self._service_headers({"Prefer": "resolution=merge-duplicates"}),
                json={
                    "email": user["email"],
                    "full_name": user["full_name"],
                },
            )
            user["approved"] = False
            self._cache_set(token, user)
            return {
                "enabled": True,
                "status": "waitlisted",
                "is_admin": False,
                "user": {
                    "id": user["id"],
                    "email": user["email"],
                    "full_name": user["full_name"],
                    "avatar_url": user["avatar_url"],
                },
                "beta_count": beta_count,
                "max_beta_users": max_beta,
            }

    async def _increment_usage(self, email: str, chunks: int = 0, docs: int = 0) -> None:
        if not is_auth_enabled() or not email or (chunks <= 0 and docs <= 0):
            return
        supa_url = get_supabase_url()
        client = self._get_client()
        try:
            # Prefer atomic SQL RPC (created in supabase_setup.sql)
            rpc_resp = await client.post(
                f"{supa_url}/rest/v1/rpc/increment_beta_usage",
                headers=self._service_headers(),
                json={
                    "p_email": email,
                    "p_chunks": int(chunks),
                    "p_docs": int(docs),
                },
                timeout=4.0,
            )
            if rpc_resp.status_code in (200, 204):
                return

            # Graceful fallback if RPC wasn't run yet: read current row + PATCH
            existing = await self._find_beta_user(email)
            if existing is None:
                return
            encoded = quote(email, safe="")
            await client.patch(
                f"{supa_url}/rest/v1/beta_users?email=eq.{encoded}",
                headers=self._service_headers(),
                json={
                    "chunks_played": int(existing.get("chunks_played") or 0) + int(chunks),
                    "docs_uploaded": int(existing.get("docs_uploaded") or 0) + int(docs),
                    "last_active_at": datetime.now(timezone.utc).isoformat(),
                },
            )
        except Exception:
            # Never disrupt student audio playback on transient analytics errors
            pass

    def schedule_usage_increment(
        self, user: dict[str, Any] | None, chunks: int = 0, docs: int = 0
    ) -> None:
        """Fire-and-forget non-blocking usage increment so playback has zero added latency."""
        if not user or not user.get("email") or not is_auth_enabled():
            return
        try:
            task = asyncio.create_task(self._increment_usage(user["email"], chunks=chunks, docs=docs))
            self._bg_tasks.add(task)
            task.add_done_callback(self._bg_tasks.discard)
        except RuntimeError:
            pass

    async def get_admin_stats(self) -> dict[str, Any]:
        supa_url = get_supabase_url()
        client = self._get_client()

        users_resp, wait_resp = await asyncio.gather(
            client.get(
                f"{supa_url}/rest/v1/beta_users?select=id,email,full_name,avatar_url,created_at,last_active_at,chunks_played,docs_uploaded&order=created_at.desc",
                headers=self._service_headers(),
            ),
            client.get(
                f"{supa_url}/rest/v1/beta_waitlist?select=id,email,full_name,created_at&order=created_at.asc",
                headers=self._service_headers(),
            ),
        )

        if users_resp.status_code != 200:
            raise HTTPException(
                status_code=502,
                detail=f"Failed to load beta_users (HTTP {users_resp.status_code}).",
            )
        if wait_resp.status_code != 200:
            raise HTTPException(
                status_code=502,
                detail=f"Failed to load beta_waitlist (HTTP {wait_resp.status_code}).",
            )

        students: list[dict[str, Any]] = users_resp.json() or []
        waitlist: list[dict[str, Any]] = wait_resp.json() or []

        cutoff_24h = datetime.now(timezone.utc) - timedelta(hours=24)
        active_today = 0
        total_docs = 0
        total_chunks = 0

        for s in students:
            total_docs += int(s.get("docs_uploaded") or 0)
            total_chunks += int(s.get("chunks_played") or 0)
            ts = s.get("last_active_at")
            if ts:
                try:
                    dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
                    if dt >= cutoff_24h:
                        active_today += 1
                except ValueError:
                    pass

        return {
            "total_users": len(students),
            "max_beta_users": get_max_beta_users(),
            "active_today": active_today,
            "waitlist_count": len(waitlist),
            "total_docs_uploaded": total_docs,
            "total_chunks_played": total_chunks,
            "students": students,
            "waitlist": waitlist,
        }

    async def build_admin_csv(self) -> str:
        stats = await self.get_admin_stats()
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            ["Name", "Email", "Joined Date", "Last Active", "Docs Uploaded", "Chunks Played"]
        )
        for s in stats["students"]:
            name = str(s.get("full_name") or "")
            email = str(s.get("email") or "")
            # Guard against CSV spreadsheet formula injection
            if name and name[0] in ("=", "+", "-", "@"):
                name = "'" + name
            writer.writerow(
                [
                    name,
                    email,
                    s.get("created_at") or "",
                    s.get("last_active_at") or "",
                    int(s.get("docs_uploaded") or 0),
                    int(s.get("chunks_played") or 0),
                ]
            )
        return buf.getvalue()


supabase_auth = SupabaseAuthManager()
