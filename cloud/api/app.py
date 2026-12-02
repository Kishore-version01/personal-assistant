from contextlib import asynccontextmanager
import logging
from fastapi import FastAPI, HTTPException, Query, status
from fastapi.middleware.cors import CORSMiddleware

from cloud.api.routes.planning import router as planning_router
from cloud.api.routes.devices import router as devices_router
from cloud.api.routes.pairing import router as pairing_router
from cloud.api.routes.sync import router as sync_router
from cloud.services.repository import get_reminder_repository
from cloud.scheduler.worker import get_scheduler_worker, get_session_scheduler_worker
from cloud.config.settings import cloud_settings
from shared.enums.reminder import ReminderStatus
from shared.schemas.reminder import (
    ReminderCreate,
    ReminderResponse,
    ReminderUpdate,
)

logging.basicConfig(level=cloud_settings.LOG_LEVEL)
logger = logging.getLogger("cloud.api")


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Lifecycle manager: starts background schedulers on startup and stops on shutdown."""
    cloud_settings.validate_production_config()
    reminder_scheduler = None
    session_scheduler = None
    if cloud_settings.ENABLE_SCHEDULER and cloud_settings.ENVIRONMENT != "test":
        logger.info("Initializing Cloud Service schedulers...")
        try:
            reminder_scheduler = get_scheduler_worker()
            reminder_scheduler.start()
        except Exception as e:
            logger.warning(f"Could not start background reminder scheduler: {e}")

        try:
            session_scheduler = get_session_scheduler_worker()
            session_scheduler.start()
        except Exception as e:
            logger.warning(f"Could not start background session scheduler: {e}")

    yield

    if reminder_scheduler:
        logger.info("Shutting down reminder scheduler...")
        try:
            reminder_scheduler.stop()
        except Exception as e:
            logger.warning(f"Could not cleanly stop reminder scheduler: {e}")

    if session_scheduler:
        logger.info("Shutting down session scheduler...")
        try:
            session_scheduler.stop()
        except Exception as e:
            logger.warning(f"Could not cleanly stop session scheduler: {e}")



app = FastAPI(
    title="Personal AI Assistant - Cloud Service",
    description="Always-on backend providing scheduling, Supabase persistence, and notification dispatch.",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=cloud_settings.CORS_ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Register routers
app.include_router(planning_router)
app.include_router(devices_router)
app.include_router(pairing_router)
app.include_router(sync_router)



@app.get("/health", tags=["Health"])
@app.get("/api/v1/health", tags=["Health"])
async def health_check():
    return {
        "status": "healthy",
        "service": "cloud-service",
        "supabase_configured": cloud_settings.is_supabase_configured,
        "environment": cloud_settings.ENVIRONMENT,
    }


@app.post(
    "/api/v1/reminders",
    response_model=ReminderResponse,
    status_code=status.HTTP_201_CREATED,
    tags=["Reminders"],
)
async def create_reminder(payload: ReminderCreate):
    repo = get_reminder_repository()
    try:
        created = await repo.create(payload)
        logger.info("Reminder created: id=%s", created.id)
        return created
    except Exception as e:
        logger.error("Error creating reminder: exception_type=%s", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to persist reminder.",
        )


@app.get(
    "/api/v1/reminders",
    response_model=list[ReminderResponse],
    tags=["Reminders"],
)
async def list_reminders(
    status: ReminderStatus | None = Query(default=None, description="Filter reminders by status")
):
    repo = get_reminder_repository()
    return await repo.list_reminders(status=status)


@app.get(
    "/api/v1/reminders/{reminder_id}",
    response_model=ReminderResponse,
    tags=["Reminders"],
)
async def get_reminder(reminder_id: str):
    repo = get_reminder_repository()
    reminder = await repo.get_by_id(reminder_id)
    if not reminder:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Reminder with ID '{reminder_id}' not found.",
        )
    return reminder


@app.patch(
    "/api/v1/reminders/{reminder_id}",
    response_model=ReminderResponse,
    tags=["Reminders"],
)
async def update_reminder(reminder_id: str, payload: ReminderUpdate):
    repo = get_reminder_repository()
    updated = await repo.update(reminder_id, payload)
    if not updated:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Reminder with ID '{reminder_id}' not found.",
        )
    return updated
