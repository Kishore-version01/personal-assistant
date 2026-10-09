"""Session repository entrypoint and factory (Phase 3.2)."""

from __future__ import annotations

from typing import Any, Literal

from cloud.db.base import (
    ClaimError,
    IdempotencyConflictError,
    RepositoryError,
    SessionRepository,
    StaleClaimError,
    compute_plan_fingerprint,
)
from cloud.db.in_memory_session_repo import InMemorySessionRepository
from cloud.db.supabase_session_repo import SupabaseSessionRepository
from shared.schemas.commit import ClaimedSession


RepositoryMode = Literal["in_memory", "supabase"]


def create_session_repository(
    mode: RepositoryMode = "in_memory",
    client: Any = None,
    supabase_url: str | None = None,
    supabase_key: str | None = None,
) -> SessionRepository:
    """Create a SessionRepository instance based on the specified mode.

    Args:
        mode: Either 'in_memory' or 'supabase'.
        client: Optional pre-configured Supabase client for 'supabase' mode.
        supabase_url: Optional Supabase URL.
        supabase_key: Optional Supabase key.

    Returns:
        SessionRepository implementation.
    """
    if mode == "in_memory":
        return InMemorySessionRepository()
    elif mode == "supabase":
        return SupabaseSessionRepository(
            client=client,
            supabase_url=supabase_url,
            supabase_key=supabase_key,
        )
    else:
        raise ValueError(f"Unsupported repository mode: '{mode}'. Must be 'in_memory' or 'supabase'.")


__all__ = [
    "ClaimError",
    "ClaimedSession",
    "IdempotencyConflictError",
    "InMemorySessionRepository",
    "RepositoryError",
    "RepositoryMode",
    "SessionRepository",
    "StaleClaimError",
    "SupabaseSessionRepository",
    "compute_plan_fingerprint",
    "create_session_repository",
]
