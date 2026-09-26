from pydantic_settings import BaseSettings, SettingsConfigDict


class AgentSettings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore"
    )

    # LLM Provider Configuration
    MODEL_PROVIDER: str = "ollama"  # "ollama", "mock", "llamacpp"
    MODEL_NAME: str = "gemma:2b"
    OLLAMA_BASE_URL: str = "http://localhost:11434"

    # Cloud Service endpoint
    CLOUD_API_URL: str = "http://localhost:8000"

    # Environment
    ENVIRONMENT: str = "development"
    LOG_LEVEL: str = "INFO"


agent_settings = AgentSettings()
