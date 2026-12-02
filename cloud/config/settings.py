from pydantic_settings import BaseSettings, SettingsConfigDict


class CloudSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore"
    )

    # Cloud API configuration
    CLOUD_API_HOST: str = "0.0.0.0"
    CLOUD_API_PORT: int = 8000
    CLOUD_API_KEY: str = ""
    CORS_ALLOWED_ORIGINS: list[str] = ["http://localhost:8081", "http://localhost:19006"]

    # Supabase configuration
    SUPABASE_URL: str = ""
    SUPABASE_KEY: str = ""
    SUPABASE_SERVICE_ROLE_KEY: str = ""

    # Scheduler configuration
    SCHEDULER_POLL_INTERVAL_SECONDS: float = 5.0
    ENABLE_SCHEDULER: bool = True
    SCHEDULER_BATCH_SIZE: int = 10
    SCHEDULER_LEASE_SECONDS: int = 300
    SCHEDULER_WORKER_ID: str = ""


    # Notification configuration (Phase 3.5)
    NOTIFICATION_PROVIDER: str = "fake"
    NOTIFICATION_MAX_ATTEMPTS: int = 3
    NOTIFICATION_INITIAL_BACKOFF_SECONDS: float = 10.0
    NOTIFICATION_BACKOFF_MULTIPLIER: float = 2.0
    NOTIFICATION_MAX_BACKOFF_SECONDS: float = 300.0
    DEFAULT_NOTIFICATION_RECIPIENT: str = ""
    REQUIRE_NOTIFICATION_RECIPIENT: bool = False
    ENABLE_DISPATCHER: bool = True

    # Environment
    ENVIRONMENT: str = "development"
    LOG_LEVEL: str = "INFO"

    @property
    def is_supabase_configured(self) -> bool:
        return bool(self.SUPABASE_URL and (self.SUPABASE_SERVICE_ROLE_KEY or self.SUPABASE_KEY))

    @property
    def is_production_provider_valid(self) -> bool:
        if self.ENVIRONMENT.lower() == "production":
            return bool(self.NOTIFICATION_PROVIDER and self.NOTIFICATION_PROVIDER.lower() != "fake")
        return True

    def validate_production_config(self) -> None:
        """Fail closed if required security/persistence settings are missing or invalid in production."""
        if self.ENVIRONMENT.lower() != "production":
            return

        placeholder_api_keys = {"", "your-cloud-api-key-here"}
        if self.CLOUD_API_KEY.strip() in placeholder_api_keys:
            raise ValueError("CLOUD_API_KEY must be set to a non-placeholder value in production.")

        placeholder_supabase_urls = {"", "https://your-project.supabase.co"}
        placeholder_supabase_keys = {"", "your-anon-or-service-role-key", "your-service-role-key"}
        active_supabase_key = self.SUPABASE_SERVICE_ROLE_KEY.strip() or self.SUPABASE_KEY.strip()
        if (
            not self.is_supabase_configured
            or self.SUPABASE_URL.strip() in placeholder_supabase_urls
            or active_supabase_key in placeholder_supabase_keys
        ):
            raise ValueError("SUPABASE_URL and a valid SUPABASE key must be configured in production.")

        if self.ENABLE_DISPATCHER and not self.is_production_provider_valid:
            raise ValueError("NOTIFICATION_PROVIDER must not be 'fake' when ENABLE_DISPATCHER is enabled in production.")


cloud_settings = CloudSettings()
