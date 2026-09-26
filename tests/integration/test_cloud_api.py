from datetime import datetime, timezone, timedelta
import pytest
import httpx
from httpx import ASGITransport

from cloud.api.app import app
from cloud.services.repository import InMemoryReminderRepository
import cloud.services.repository as repo_module


@pytest.fixture(autouse=True)
def clean_in_memory_repository():
    """Reset repository before each test."""
    repo_module._global_repository = InMemoryReminderRepository()
    yield
    repo_module._global_repository = None


@pytest.mark.asyncio
async def test_api_health():
    transport = ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.get("/health")
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "healthy"
        assert data["service"] == "cloud-service"


@pytest.mark.asyncio
async def test_api_create_and_list_reminders():
    transport = ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        target_time = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
        create_payload = {
            "title": "Study dynamic programming",
            "scheduled_at": target_time,
            "recipient": "user@example.com",
        }

        # Create
        res = await client.post("/api/v1/reminders", json=create_payload)
        assert res.status_code == 201
        created = res.json()
        assert created["title"] == "Study dynamic programming"
        assert created["status"] == "pending"
        reminder_id = created["id"]

        # List
        list_res = await client.get("/api/v1/reminders")
        assert list_res.status_code == 200
        items = list_res.json()
        assert len(items) == 1
        assert items[0]["id"] == reminder_id

        # Get Single
        single_res = await client.get(f"/api/v1/reminders/{reminder_id}")
        assert single_res.status_code == 200
        assert single_res.json()["id"] == reminder_id
