"""API dependencies for authentication and session repository injection (Phase 3.3)."""

from __future__ import annotations

import logging
import os
import secrets
from fastapi import HTTPException, Security, status
from fastapi.security import APIKeyHeader

from cloud.config.settings import cloud_settings
from cloud.db.base import RepositoryError, SessionRepository
from cloud.db.in_memory_session_repo import InMemorySessionRepository
from cloud.db.supabase_session_repo import SupabaseSessionRepository

logger = logging.getLogger("cloud.api.dependencies")

API_KEY_HEADER = APIKeyHeader(name="X-API-Key", auto_error=False)

# Module-level default in-memory repository for local development and non-production fallback
_default_in_memory_session_repo = InMemorySessionRepository()
_cached_supabase_session_repo: SupabaseSessionRepository | None = None
_cached_supabase_config: tuple[str, str] | None = None


def verify_api_key(
    api_key: str | None = Security(API_KEY_HEADER),
) -> str:
    """Validate incoming request's X-API-Key header using constant-time comparison.

    Requires CLOUD_API_KEY to be set in environment or cloud_settings.
    Never accepts GEMINI_API_KEY or other credentials.
    """
    expected_key = os.getenv("CLOUD_API_KEY") or cloud_settings.CLOUD_API_KEY

    # Reject if server has no configured cloud key or if client didn't supply key
    if not expected_key or not expected_key.strip():
        logger.error("CLOUD_API_KEY is not configured on the server.")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing API key.",
        )

    if not api_key or not api_key.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing API key.",
        )

    # Constant-time comparison to prevent timing attacks
    if not secrets.compare_digest(api_key, expected_key):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing API key.",
        )

    return api_key


def get_session_repository() -> SessionRepository:
    """Dependency provider for SessionRepository.

    Returns SupabaseSessionRepository when configured.
    Fails safely in production if Supabase is unconfigured.
    Defaults to InMemorySessionRepository in non-production local environments.
    Can be overridden in tests via app.dependency_overrides.
    """
    global _cached_supabase_session_repo, _cached_supabase_config

    if cloud_settings.is_supabase_configured:
        config_key = (
            cloud_settings.SUPABASE_URL,
            cloud_settings.SUPABASE_SERVICE_ROLE_KEY or cloud_settings.SUPABASE_KEY,
        )
        if _cached_supabase_session_repo is not None and _cached_supabase_config == config_key:
            return _cached_supabase_session_repo
        try:
            repo = SupabaseSessionRepository()
            _cached_supabase_session_repo = repo
            _cached_supabase_config = config_key
            return repo
        except Exception as e:
            logger.error("Failed to initialize SupabaseSessionRepository: %s", e)
            if cloud_settings.ENVIRONMENT == "production":
                raise RepositoryError("Supabase repository unavailable in production.") from e
            return _default_in_memory_session_repo

    if cloud_settings.ENVIRONMENT == "production":
        raise RepositoryError("Supabase configuration is required in production environment.")

    return _default_in_memory_session_repo
