web: uvicorn cloud.api.app:app --host 0.0.0.0 --port ${PORT:-8000}
worker: python -m cloud.scheduler.worker
