# Phase 5.4: Production Build & Deployment Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Containerize the Cloud Service (`cloud/` + `shared/`) with a multi-stage, non-root Docker build and `docker-compose.yml` (API + standalone scheduler worker), enforce fail-closed production configuration validation in FastAPI and the worker entrypoint, provide PaaS deployment manifests (`railway.toml`, `Procfile`), and configure Expo EAS Build (`frontend/eas.json`) and static web export (`npx expo export -p web`).

**Architecture:** The Cloud Service runs from a single multi-stage Python 3.11-slim Docker image containing only `cloud/`, `shared/`, and `pyproject.toml` (strictly excluding `agent/` and `local/` per ADR-004). Two runtime processes share this image with distinct entrypoints: the FastAPI server (`uvicorn cloud.api.app:app`) with `ENABLE_SCHEDULER=false` when scaled horizontally, and the standalone scheduler worker (`python -m cloud.scheduler.worker`). Both entrypoints execute `cloud_settings.validate_production_config()` at startup so `ENVIRONMENT=production` fails closed if `CLOUD_API_KEY`, Supabase credentials, or a non-fake notification provider are missing. The Expo frontend is configured via `frontend/eas.json` (development/preview/production profiles with zero embedded secrets) and `frontend/app.json` for native EAS builds and static web export.

**Tech Stack:** Docker (multi-stage `python:3.11-slim`), Docker Compose, FastAPI + Uvicorn, Pydantic Settings v2, APScheduler, Railway (`railway.toml`) / `Procfile`, Expo SDK 58 (`eas.json`, `expo export`), Pytest, TypeScript (`tsc --noEmit`).

**Spec:** Phase 5.4 Production Build & Deployment Pipeline (ADR-004 Cloud/Local Boundary).

---

## Completion Criteria

1. **Container Build & Compose Topology:**
   - Multi-stage `cloud/Dockerfile` builds cleanly with a non-root user (`appuser`), includes a `/health` `HEALTHCHECK`, and contains zero files from `agent/` or `local/`.
   - `docker-compose.yml` defines `cloud-api` and `cloud-worker` sharing the same image with distinct entrypoints, passes `docker compose config`, and `cloud-api` responds `200 OK` on `/health` and `/api/v1/health`.
2. **Fail-Closed Production Security:**
   - When `ENVIRONMENT=production`, `CloudSettings.validate_production_config()` raises `ValueError` at startup (in both `cloud/api/app.py` lifespan and `cloud/scheduler/worker.py` entrypoint) if:
     - `CLOUD_API_KEY` is empty or matches a placeholder (e.g., `"your-cloud-api-key-here"`).
     - `is_supabase_configured` is `False` or `SUPABASE_URL` is a placeholder.
     - `ENABLE_DISPATCHER=True` and `is_production_provider_valid` is `False` (i.e., `NOTIFICATION_PROVIDER=fake`).
   - `FakeNotificationProvider` cannot be used in `ENVIRONMENT=production`.
3. **CORS & PaaS Readiness:**
   - `cloud/api/app.py` mounts `CORSMiddleware` configured via `cloud_settings.CORS_ALLOWED_ORIGINS`.
   - `railway.toml` and `Procfile` accurately reference `cloud/Dockerfile`, `/health`, `uvicorn cloud.api.app:app`, and `python -m cloud.scheduler.worker`.
4. **Frontend Build & Export:**
   - `frontend/eas.json` defines `development`, `preview`, and `production` profiles with zero secrets baked in.
   - `cd frontend && npx tsc --noEmit`, `cd frontend && npm test`, and `cd frontend && npx expo export -p web` all succeed with exit code `0`.
5. **Automated Test Suite:**
   - `pytest tests/unit/test_production_config.py` and the existing `pytest` suite pass with zero failures.

---

## Rules

1. **ADR-004 Strict Boundary:** The `cloud/` container image MUST NOT copy, install, or import anything from `agent/` or `local/`. Only `cloud/`, `shared/`, and `pyproject.toml` are permitted in the container build context.
2. **Fail-Closed Production Security:** In `ENVIRONMENT=production`, missing or placeholder `CLOUD_API_KEY`, missing Supabase config, or `NOTIFICATION_PROVIDER=fake` (when dispatcher is enabled) MUST abort startup immediately rather than falling back to insecure defaults.
3. **Zero Baked Secrets:** Never embed API keys, Supabase keys, signing certificates, or `.env` files into `cloud/Dockerfile`, `docker-compose.yml`, `railway.toml`, `Procfile`, or `frontend/eas.json`. All secrets must be injected at runtime via environment variables.
4. **TDD / Verification-First:** Write failing unit tests in `tests/unit/test_production_config.py` before implementing production config validation, lifespan enforcement, CORS middleware, and worker entrypoint logic.

---

## Allowed Files

Only the following files may be created or modified during Phase 5.4 execution:

- **Modify:**
  - `cloud/config/settings.py`
  - `cloud/api/app.py`
  - `cloud/scheduler/worker.py`
  - `frontend/app.json`
  - `frontend/package.json`
  - `.env.example` (only if adding `CORS_ALLOWED_ORIGINS` example)
- **Create:**
  - `.dockerignore`
  - `cloud/Dockerfile`
  - `docker-compose.yml`
  - `railway.toml`
  - `Procfile`
  - `frontend/eas.json`
  - `tests/unit/test_production_config.py`

---

## Global Constraints & Review Focus

- **Global Constraints:**
  - Maintain compatibility with existing `ENVIRONMENT=development` and `ENVIRONMENT=test` flows so local dev and existing unit/integration tests are unaffected.
  - Keep `pyproject.toml` unchanged; ensure `pip install --no-cache-dir .` inside `cloud/Dockerfile` succeeds even when `agent/` and `local/` directories are absent from the build context.
- **Review Focus (5 Edge Cases):**
  1. **Missing or placeholder env vars in production fail closed:** Verify `ENVIRONMENT=production` rejects empty strings AND `.env.example` placeholder strings (`"your-cloud-api-key-here"`, `"https://your-project.supabase.co"`, `"your-anon-or-service-role-key"`).
  2. **Container running without `agent/` or `local/` directories:** Verify `.dockerignore` and `cloud/Dockerfile` exclude `agent/` and `local/`, and `python -c "import cloud.api.app; import cloud.scheduler.worker"` succeeds inside the container without `ModuleNotFoundError`.
  3. **Worker & API sharing the same image with different entrypoints:** Verify `docker-compose.yml` uses the same built image for `cloud-api` (`uvicorn cloud.api.app:app`) and `cloud-worker` (`python -m cloud.scheduler.worker`), with `ENABLE_SCHEDULER=false` on `cloud-api` to avoid duplicate polling.
  4. **CORS & healthcheck readiness:** Verify `CORSMiddleware` responds with proper `Access-Control-Allow-Origin` headers for configured origins and `/health` returns `200 OK` without requiring authentication.
  5. **Expo web static bundle path resolution:** Verify `frontend/app.json` web bundler/output settings work with `npx expo export -p web` and resolve assets (`./assets/favicon.png`, etc.) cleanly into `frontend/dist/`.

---

## Tasks

### Task 1: Production Config Validation & CORS Settings

**Files:**
- Modify: `cloud/config/settings.py`
- Modify: `.env.example`
- Create: `tests/unit/test_production_config.py`

**Interfaces:**
Add to `CloudSettings` in `cloud/config/settings.py`:
```python
CORS_ALLOWED_ORIGINS: list[str] = ["http://localhost:8081", "http://localhost:19006"]

def validate_production_config(self) -> None:
    """Fail closed if required security/persistence settings are missing or invalid in production."""
```
- Placeholder values to reject in production:
  - `CLOUD_API_KEY`: `""`, `"your-cloud-api-key-here"`
  - `SUPABASE_URL`: `""`, `"https://your-project.supabase.co"`
  - `SUPABASE_KEY` / `SUPABASE_SERVICE_ROLE_KEY`: `""`, `"your-anon-or-service-role-key"`, `"your-service-role-key"`
- If `self.ENVIRONMENT.lower() == "production"`:
  - Raise `ValueError` if `CLOUD_API_KEY` is missing or a placeholder.
  - Raise `ValueError` if `not self.is_supabase_configured` or `SUPABASE_URL` / active key is a placeholder.
  - Raise `ValueError` if `self.ENABLE_DISPATCHER and not self.is_production_provider_valid`.
- Non-production environments (`development`, `test`, `staging`) must pass `validate_production_config()` without error.

- [ ] **Step 1: Write failing unit tests for `validate_production_config` and `CORS_ALLOWED_ORIGINS`**

Create `tests/unit/test_production_config.py`:
```python
import pytest
from cloud.config.settings import CloudSettings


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
```

- [ ] **Step 2: Run pytest to verify the new tests fail**

Run: `pytest tests/unit/test_production_config.py`
Expected: `AttributeError: 'CloudSettings' object has no attribute 'validate_production_config'`.

- [ ] **Step 3: Implement `CORS_ALLOWED_ORIGINS` and `validate_production_config` in `cloud/config/settings.py`**

Update `cloud/config/settings.py` to add `CORS_ALLOWED_ORIGINS` and `validate_production_config(self) -> None`. Also document `CORS_ALLOWED_ORIGINS` in `.env.example`.

- [ ] **Step 4: Run pytest to verify Task 1 tests pass**

Run: `pytest tests/unit/test_production_config.py`
Expected: All 6 tests pass.

- [ ] **Step 5: Verify no regressions in existing config tests**

Run: `pytest tests/unit/`
Expected: Existing unit tests continue to pass.

---

### Task 2: FastAPI Production Lifespan & CORS Middleware

**Files:**
- Modify: `cloud/api/app.py`
- Modify: `tests/unit/test_production_config.py`

**Interfaces:**
- In `cloud/api/app.py`:
  - Call `cloud_settings.validate_production_config()` at the top of `lifespan(app: FastAPI)` before starting any schedulers.
  - Register `fastapi.middleware.cors.CORSMiddleware` on `app` with:
    - `allow_origins=cloud_settings.CORS_ALLOWED_ORIGINS`
    - `allow_credentials=True`
    - `allow_methods=["*"]`
    - `allow_headers=["*"]`

- [ ] **Step 1: Add failing tests for lifespan fail-closed behavior and CORS headers**

Append to `tests/unit/test_production_config.py`:
```python
from fastapi.testclient import TestClient
from cloud.api import app as app_module


def test_app_lifespan_fails_closed_in_production_with_missing_config(monkeypatch):
    monkeypatch.setattr(app_module.cloud_settings, "ENVIRONMENT", "production")
    monkeypatch.setattr(app_module.cloud_settings, "CLOUD_API_KEY", "")
    with pytest.raises(ValueError, match="CLOUD_API_KEY"):
        with TestClient(app_module.app):
            pass


def test_app_health_and_cors_headers():
    with TestClient(app_module.app) as client:
        resp = client.get(
            "/health",
            headers={"Origin": "http://localhost:8081"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "healthy"
        assert resp.headers.get("access-control-allow-origin") == "http://localhost:8081"
```

- [ ] **Step 2: Run pytest to verify the new tests fail**

Run: `pytest tests/unit/test_production_config.py`
Expected: `test_app_lifespan_fails_closed_in_production_with_missing_config` and/or CORS assertion fails.

- [ ] **Step 3: Update `cloud/api/app.py`**

1. Import `CORSMiddleware` from `fastapi.middleware.cors`.
2. Call `cloud_settings.validate_production_config()` at the beginning of `lifespan`.
3. Add `app.add_middleware(CORSMiddleware, allow_origins=cloud_settings.CORS_ALLOWED_ORIGINS, allow_credentials=True, allow_methods=["*"], allow_headers=["*"])` after `app = FastAPI(...)`.

- [ ] **Step 4: Run pytest to verify all tests in `tests/unit/test_production_config.py` pass**

Run: `pytest tests/unit/test_production_config.py`
Expected: All 8 tests pass.

- [ ] **Step 5: Run full API test suite to confirm no regressions**

Run: `pytest tests/`
Expected: All existing tests pass.

---

### Task 3: Standalone Scheduler Worker Entrypoint

**Files:**
- Modify: `cloud/scheduler/worker.py`
- Modify: `tests/unit/test_production_config.py`

**Interfaces:**
Add to `cloud/scheduler/worker.py`:
```python
async def run_worker(stop_event: asyncio.Event | None = None) -> None:
    """Validate production config, start both scheduler workers, and wait until stop_event is set."""

def main() -> None:
    """CLI entrypoint for `python -m cloud.scheduler.worker`."""
```
- `run_worker()` must:
  1. Call `cloud_settings.validate_production_config()` (fail closed before starting APScheduler).
  2. Start `get_scheduler_worker()` and `get_session_scheduler_worker()`.
  3. Wait on `stop_event` (handling `SIGINT`/`SIGTERM` when `stop_event` is `None`).
  4. Stop both workers in a `finally:` block.

- [ ] **Step 1: Write failing tests for `run_worker` fail-closed validation and clean shutdown**

Append to `tests/unit/test_production_config.py`:
```python
import asyncio
from cloud.scheduler import worker as worker_module


async def test_run_worker_fails_closed_in_production(monkeypatch):
    monkeypatch.setattr(worker_module.cloud_settings, "ENVIRONMENT", "production")
    monkeypatch.setattr(worker_module.cloud_settings, "CLOUD_API_KEY", "")
    with pytest.raises(ValueError, match="CLOUD_API_KEY"):
        await worker_module.run_worker(stop_event=asyncio.Event())


async def test_run_worker_starts_and_stops_cleanly(monkeypatch):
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
    await worker_module.run_worker(stop_event=stop_event)

    assert started == ["reminder", "session"]
    assert stopped == ["reminder", "session"]
```

- [ ] **Step 2: Run pytest to verify the new tests fail**

Run: `pytest tests/unit/test_production_config.py`
Expected: `AttributeError: module 'cloud.scheduler.worker' has no attribute 'run_worker'`.

- [ ] **Step 3: Implement `run_worker()`, `main()`, and `if __name__ == "__main__":` in `cloud/scheduler/worker.py`**

Implement `run_worker` with `signal` handling for `SIGINT` and `SIGTERM` (gracefully handling Windows `NotImplementedError` on `loop.add_signal_handler` by falling back to `signal.signal`), and `main()` calling `asyncio.run(run_worker())`.

- [ ] **Step 4: Run pytest to verify all tests pass**

Run: `pytest tests/unit/test_production_config.py`
Expected: All 10 tests pass.

- [ ] **Step 5: Verify module invocation help/import**

Run: `python -c "import cloud.scheduler.worker as w; assert callable(w.main) and callable(w.run_worker)"`
Expected: Exit code `0`.

---

### Task 4: Multi-Stage Cloud Dockerfile, `.dockerignore`, & `docker-compose.yml`

**Files:**
- Create: `.dockerignore`
- Create: `cloud/Dockerfile`
- Create: `docker-compose.yml`

**Config Schemas:**
1. `.dockerignore`:
   - Exclude `.git`, `.venv`, `venv`, `__pycache__`, `*.pyc`, `.env`, `.env.*`, `agent/`, `local/`, `frontend/`, `tests/`, `docs/`, `*.md` (except `README.md` if `pyproject.toml` references `readme = "README.md"` — note `pyproject.toml` line 9 has `readme = "README.md"`, so keep `README.md` or ensure `pip install` does not fail if `README.md` is missing by copying `README.md` in builder or not excluding it!).
2. `cloud/Dockerfile`:
   - **Stage 1 (`builder`)**: `FROM python:3.11-slim AS builder`
     - `WORKDIR /build`
     - Copy `pyproject.toml` and `README.md` (if present/required by `pyproject.toml`), `cloud/`, and `shared/`.
     - `RUN pip install --no-cache-dir --prefix=/install .`
   - **Stage 2 (`runtime`)**: `FROM python:3.11-slim AS runtime`
     - Create non-root user: `RUN groupadd --gid 10001 appgroup && useradd --uid 10001 --gid appgroup --shell /bin/false --create-home appuser`
     - `WORKDIR /app`
     - `COPY --from=builder /install /usr/local`
     - `COPY --chown=appuser:appgroup cloud/ ./cloud/`
     - `COPY --chown=appuser:appgroup shared/ ./shared/`
     - `ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1`
     - `USER appuser`
     - `EXPOSE 8000`
     - `HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=3)" || exit 1`
     - `CMD ["sh", "-c", "uvicorn cloud.api.app:app --host 0.0.0.0 --port ${PORT:-8000}"]`
3. `docker-compose.yml`:
   - Service `cloud-api`:
     - `build: { context: ., dockerfile: cloud/Dockerfile }`
     - `image: pa-cloud:latest`
     - `env_file: .env`
     - `environment`: `ENABLE_SCHEDULER: "false"`, `CLOUD_API_HOST: "0.0.0.0"`, `CLOUD_API_PORT: "8000"`
     - `ports: ["8000:8000"]`
     - `restart: unless-stopped`
   - Service `cloud-worker`:
     - `image: pa-cloud:latest`
     - `depends_on: { cloud-api: { condition: service_healthy } }`
     - `env_file: .env`
     - `command: ["python", "-m", "cloud.scheduler.worker"]`
     - `healthcheck: { disable: true }`
     - `restart: unless-stopped`

- [ ] **Step 1: Create `.dockerignore` enforcing ADR-004 boundary**

Write `.dockerignore` excluding `agent/`, `local/`, `frontend/`, `tests/`, `docs/`, `.env`, `.git/`, `.venv/`, `__pycache__/`. Keep `README.md` and `pyproject.toml` unignored.

- [ ] **Step 2: Create multi-stage `cloud/Dockerfile`**

Write `cloud/Dockerfile` with builder + non-root runtime stage, `HEALTHCHECK`, and `uvicorn` default command.

- [ ] **Step 3: Create `docker-compose.yml`**

Write `docker-compose.yml` defining `cloud-api` and `cloud-worker` sharing `pa-cloud:latest`.

- [ ] **Step 4: Validate Compose syntax and Docker build (if Docker daemon is available)**

Run: `docker compose config`
If Docker daemon is running:
Run: `docker build -f cloud/Dockerfile -t pa-cloud:test .`
Run: `docker run --rm pa-cloud:test python -c "import os, cloud.api.app, cloud.scheduler.worker; assert not os.path.exists('agent') and not os.path.exists('local')"`
Expected: `docker compose config` exits `0`; if Docker is available, image builds and ADR-004 boundary assertion passes.

- [ ] **Step 5: Verify no secrets are present in `cloud/Dockerfile` or `docker-compose.yml`**

Inspect both files to confirm zero hardcoded keys or `.env` copies.

---

### Task 5: PaaS Deployment Manifests (`railway.toml` & `Procfile`)

**Files:**
- Create: `railway.toml`
- Create: `Procfile`

**Config Schemas:**
1. `railway.toml`:
```toml
[build]
builder = "DOCKERFILE"
dockerfilePath = "cloud/Dockerfile"

[deploy]
healthcheckPath = "/health"
healthcheckTimeout = 30
restartPolicyType = "ON_FAILURE"
restartPolicyMaxRetries = 5
```
2. `Procfile`:
```
web: uvicorn cloud.api.app:app --host 0.0.0.0 --port ${PORT:-8000}
worker: python -m cloud.scheduler.worker
```

- [ ] **Step 1: Create `railway.toml`**

Write `railway.toml` pointing to `cloud/Dockerfile` and `/health`.

- [ ] **Step 2: Create `Procfile`**

Write `Procfile` defining `web` and `worker` process types.

- [ ] **Step 3: Validate `railway.toml` TOML syntax**

Run: `python -c "import tomllib; tomllib.load(open('railway.toml', 'rb'))"`
Expected: Exit code `0`.

- [ ] **Step 4: Verify `Procfile` commands match `cloud/api/app.py` and `cloud/scheduler/worker.py`**

Confirm `cloud.api.app:app` and `cloud.scheduler.worker` module paths are valid.

- [ ] **Step 5: Verify zero secrets in `railway.toml` and `Procfile`**

Confirm neither file contains API keys or credentials.

---

### Task 6: Frontend EAS Build & Static Web Export

**Files:**
- Create: `frontend/eas.json`
- Modify: `frontend/app.json`
- Modify: `frontend/package.json`

**Config Schemas:**
1. `frontend/eas.json`:
```json
{
  "cli": {
    "version": ">= 12.0.0",
    "appVersionSource": "remote"
  },
  "build": {
    "development": {
      "developmentClient": true,
      "distribution": "internal"
    },
    "preview": {
      "distribution": "internal"
    },
    "production": {
      "autoIncrement": true
    }
  },
  "submit": {
    "production": {}
  }
}
```
2. `frontend/app.json`:
   - Add `"bundleIdentifier": "com.personalai.assistant"` under `expo.ios`.
   - Add `"package": "com.personalai.assistant"` under `expo.android`.
   - Update `expo.web` to `{"favicon": "./assets/favicon.png", "bundler": "metro", "output": "single"}`.
3. `frontend/package.json`:
   - Add `"export:web": "expo export -p web"` to `scripts`.

- [ ] **Step 1: Create `frontend/eas.json`**

Write `frontend/eas.json` with `development`, `preview`, and `production` profiles and zero secrets.

- [ ] **Step 2: Update `frontend/app.json` and `frontend/package.json`**

Add `ios.bundleIdentifier`, `android.package`, `web.bundler`/`web.output` in `frontend/app.json`, and `export:web` script in `frontend/package.json`.

- [ ] **Step 3: Run TypeScript typecheck and Jest unit tests**

Run: `cd frontend && npx tsc --noEmit`
Run: `cd frontend && npm test`
Expected: Both exit with code `0`.

- [ ] **Step 4: Run Expo web static export**

Run: `cd frontend && npx expo export -p web`
Expected: Exits with code `0` and generates static bundle in `frontend/dist/` (including `index.html` and favicon/assets).

- [ ] **Step 5: Verify JSON validity and zero secrets in `frontend/eas.json` and `frontend/app.json`**

Run: `python -c "import json; json.load(open('frontend/eas.json')); json.load(open('frontend/app.json'))"`
Expected: Exit code `0`.

---

## Final Verification Checklist

1. `pytest tests/` — all unit & integration tests pass.
2. `cd frontend && npx tsc --noEmit && npm test && npx expo export -p web` — all pass.
3. `docker compose config` (and `docker build -f cloud/Dockerfile -t pa-cloud:test .` if Docker daemon is running) — succeeds with no `agent/` or `local/` files inside the container.
4. `git status` — only files listed in **Allowed Files** are modified or created.
