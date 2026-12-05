import asyncio
import pytest
from fastapi.middleware.cors import CORSMiddleware

from cloud.config.settings import CloudSettings
from cloud.api import app as app_module
from cloud.scheduler import worker as worker_module


def test_validate_production_config_allows_development():
    settings = CloudSettings(ENVIRONMENT="development", CLOUD_API_KEY="", NOTIFICATION_PROVIDER="fake")
    settings.validate_production_config()


def test_validate_production_config_fails_without_api_key():
    settings = CloudSettings(
        ENVIRONMENT="production",
        CLOUD_API_KEY="",
        SUPABASE_URL="https://real.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY="real-service-key",
        NOTIFICATION_PROVIDER="expo",
    )
    with pytest.raises(ValueError, match="CLOUD_API_KEY"):
        settings.validate_production_config()


def test_validate_production_config_fails_with_placeholder_api_key():
    settings = CloudSettings(
        ENVIRONMENT="production",
        CLOUD_API_KEY="your-cloud-api-key-here",
        SUPABASE_URL="https://real.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY="real-service-key",
        NOTIFICATION_PROVIDER="expo",
    )
    with pytest.raises(ValueError, match="CLOUD_API_KEY"):
        settings.validate_production_config()


def test_validate_production_config_fails_without_supabase():
    settings = CloudSettings(
        ENVIRONMENT="production",
        CLOUD_API_KEY="super-secret-prod-key",
        SUPABASE_URL="",
        SUPABASE_KEY="",
        SUPABASE_SERVICE_ROLE_KEY="",
        NOTIFICATION_PROVIDER="expo",
    )
    with pytest.raises(ValueError, match="SUPABASE"):
        settings.validate_production_config()


def test_validate_production_config_fails_with_placeholder_supabase_url():
    settings = CloudSettings(
        ENVIRONMENT="production",
        CLOUD_API_KEY="super-secret-prod-key",
        SUPABASE_URL="https://your-project.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY="real-service-key",
        NOTIFICATION_PROVIDER="expo",
    )
    with pytest.raises(ValueError, match="SUPABASE"):
        settings.validate_production_config()


def test_validate_production_config_fails_with_placeholder_supabase_key():
    settings = CloudSettings(
        ENVIRONMENT="production",
        CLOUD_API_KEY="super-secret-prod-key",
        SUPABASE_URL="https://real.supabase.co",
        SUPABASE_KEY="your-anon-or-service-role-key",
        SUPABASE_SERVICE_ROLE_KEY="",
        NOTIFICATION_PROVIDER="expo",
    )
    with pytest.raises(ValueError, match="SUPABASE"):
        settings.validate_production_config()


def test_validate_production_config_fails_with_fake_notification_provider():
    settings = CloudSettings(
        ENVIRONMENT="production",
        CLOUD_API_KEY="super-secret-prod-key",
        SUPABASE_URL="https://real.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY="real-service-key",
        NOTIFICATION_PROVIDER="fake",
        ENABLE_DISPATCHER=True,
    )
    with pytest.raises(ValueError, match="NOTIFICATION_PROVIDER"):
        settings.validate_production_config()


def test_validate_production_config_passes_with_valid_production_settings():
    settings = CloudSettings(
        ENVIRONMENT="production",
        CLOUD_API_KEY="super-secret-prod-key",
        SUPABASE_URL="https://real.supabase.co",
        SUPABASE_SERVICE_ROLE_KEY="real-service-key",
        NOTIFICATION_PROVIDER="expo",
        ENABLE_DISPATCHER=True,
    )
    settings.validate_production_config()


def _run_sync(coro):
    """Drive an async coroutine without creating a ProactorEventLoop (avoids Python 3.14 Windows pytest hang)."""
    try:
        coro.send(None)
    except StopIteration as exc:
        return exc.value
    raise RuntimeError("Coroutine yielded unexpectedly in synchronous unit test")


def test_app_lifespan_fails_closed_in_production_with_missing_config(monkeypatch):
    monkeypatch.setattr(app_module.cloud_settings, "ENVIRONMENT", "production")
    monkeypatch.setattr(app_module.cloud_settings, "CLOUD_API_KEY", "")

    async def _run():
        async with app_module.lifespan(app_module.app):
            pass

    with pytest.raises(ValueError, match="CLOUD_API_KEY"):
        _run_sync(_run())


def test_app_health_and_cors_headers():
    cors_middlewares = [m for m in app_module.app.user_middleware if m.cls is CORSMiddleware]
    assert len(cors_middlewares) == 1
    assert "http://localhost:8081" in cors_middlewares[0].kwargs["allow_origins"]

    health = _run_sync(app_module.health_check())
    assert health["status"] == "healthy"


def test_run_worker_fails_closed_in_production(monkeypatch):
    monkeypatch.setattr(worker_module.cloud_settings, "ENVIRONMENT", "production")
    monkeypatch.setattr(worker_module.cloud_settings, "CLOUD_API_KEY", "")
    with pytest.raises(ValueError, match="CLOUD_API_KEY"):
        _run_sync(worker_module.run_worker(stop_event=asyncio.Event()))


def test_run_worker_starts_and_stops_cleanly(monkeypatch):
    started = []
    stopped = []

    class DummyWorker:
        def __init__(self, name):
            self.name = name

        def start(self):
            started.append(self.name)

        def stop(self):
            stopped.append(self.name)

    monkeypatch.setattr(worker_module.cloud_settings, "ENVIRONMENT", "test")
    monkeypatch.setattr(worker_module, "get_scheduler_worker", lambda: DummyWorker("reminder"))
    monkeypatch.setattr(worker_module, "get_session_scheduler_worker", lambda: DummyWorker("session"))

    stop_event = asyncio.Event()
    stop_event.set()
    _run_sync(worker_module.run_worker(stop_event=stop_event))

    assert started == ["reminder", "session"]
    assert stopped == ["reminder", "session"]


def test_create_supabase_client_disables_http2():
    from cloud.db.supabase_client import create_supabase_client

    client = create_supabase_client("  https://example.supabase.co  ", "sb_secret_abc\ndef  ")
    http_client = client.options.httpx_client
    assert http_client is not None
    assert http_client._transport._pool._http2 is False
    assert client.postgrest.session is http_client
    assert client.supabase_key == "sb_secret_abcdef"
    assert str(client.supabase_url) == "https://example.supabase.co/"


def test_get_session_repository_caches_supabase_instance(monkeypatch):
    from cloud.api import dependencies

    created = []

    class DummyRepo:
        pass

    monkeypatch.setattr(dependencies.cloud_settings, "SUPABASE_URL", "https://real.supabase.co")
    monkeypatch.setattr(dependencies.cloud_settings, "SUPABASE_SERVICE_ROLE_KEY", "service-key")
    monkeypatch.setattr(dependencies, "_cached_supabase_session_repo", None)
    monkeypatch.setattr(dependencies, "_cached_supabase_config", None)
    monkeypatch.setattr(dependencies, "SupabaseSessionRepository", lambda: created.append(1) or DummyRepo())

    first = dependencies.get_session_repository()
    second = dependencies.get_session_repository()

    assert first is second
    assert len(created) == 1
