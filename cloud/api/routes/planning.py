"""Planning commit routes (Phase 3.3).

Exposes POST /api/v1/plans/commit for atomically persisting approved ActionPlan workloads.
"""

from __future__ import annotations

import logging
from fastapi import APIRouter, Depends, HTTPException, Response, status

from cloud.api.dependencies import get_session_repository, verify_api_key
from cloud.db.base import IdempotencyConflictError, RepositoryError, SessionRepository
from local.agent.reasoning.staging import ActionPlan
from shared.schemas.commit import CommitPlanRequest, CommitPlanResponse

logger = logging.getLogger("cloud.api.routes.planning")

router = APIRouter(prefix="/api/v1/plans", tags=["Planning"])


@router.post(
    "/commit",
    response_model=CommitPlanResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Commit an approved ActionPlan atomically",
    description="Persists all staged sessions of an approved plan or returns an idempotent replay.",
)
async def commit_plan(
    payload: CommitPlanRequest,
    response: Response,
    repo: SessionRepository = Depends(get_session_repository),
    _: str = Depends(verify_api_key),
) -> CommitPlanResponse:
    """Atomically commit an approved ActionPlan into the cloud persistence store."""
    actions = []
    for action in payload.actions:
        if action.recipient is None and payload.recipient is not None:
            actions.append(action.model_copy(update={"recipient": payload.recipient}))
        else:
            actions.append(action)

    try:
        plan = ActionPlan(
            approval_id=payload.approval_id,
            actions=actions,
        )
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Invalid action plan payload: {e}",
        ) from e

    try:
        result = repo.atomic_commit_plan(plan)
    except IdempotencyConflictError as e:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Approval ID was previously committed with conflicting plan actions.",
        ) from e
    except RepositoryError as e:
        logger.error("Repository error persisting plan: %s", e)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Persistence service is temporarily unavailable.",
        ) from e
    except Exception as e:
        logger.error("Unexpected error during plan commit: %s", e, exc_info=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal server error.",
        ) from e

    # 200 OK for idempotent replay, 201 Created for initial commit
    if result.is_idempotent_replay:
        response.status_code = status.HTTP_200_OK
    else:
        response.status_code = status.HTTP_201_CREATED

    return result
