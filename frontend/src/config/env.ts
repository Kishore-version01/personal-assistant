import Constants from 'expo-constants';

export interface AppEnvConfig {
  /**
   * Base URL for the cloud API backend (e.g. "http://10.0.2.2:8000" for Android emulator,
   * "http://localhost:8000" for iOS simulator / web, or deployed HTTPS URL).
   * Null if not configured.
   */
  cloudApiBaseUrl: string | null;

  /**
   * EAS Project ID for Expo Push Notification service.
   * Null if not configured. Real remote push requires this ID.
   */
  easProjectId: string | null;

  /**
   * Current runtime environment.
   */
  environment: 'development' | 'preview' | 'production' | 'test';
}

/**
 * Validates that a string is a well-formed HTTP/HTTPS URL.
 * Returns the normalized URL without trailing slash, or null if invalid.
 */
export function validateAndNormalizeUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return null;
  }

  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed.replace(/\/+$/, '');
    }
  } catch {
    // Malformed URL
    return null;
  }
  return null;
}

/**
 * Validates and extracts public, non-secret client configuration.
 *
 * CRITICAL SECURITY ARCHITECTURE NOTE:
 * Expo client-side variables (EXPO_PUBLIC_*) and app.json extra properties are
 * packaged directly into the client JavaScript bundle.
 * Secrets such as GEMINI_API_KEY and CLOUD_API_KEY MUST NEVER be exposed here
 * or injected via build-time public variables.
 * They are stored exclusively on-device in hardware/OS secure storage via SecureCredentialStore.
 */
export function getEnvConfig(): AppEnvConfig {
  const extra = Constants.expoConfig?.extra ?? {};

  // Resolve cloud API base URL from EXPO_PUBLIC_CLOUD_API_URL or app.json extra.cloudApiBaseUrl
  const rawApiUrl =
    process.env.EXPO_PUBLIC_CLOUD_API_URL ??
    (typeof extra.cloudApiBaseUrl === 'string' ? extra.cloudApiBaseUrl : null);

  const cloudApiBaseUrl = validateAndNormalizeUrl(rawApiUrl);

  // Resolve EAS project ID from EXPO_PUBLIC_EAS_PROJECT_ID or app.json extra.eas.projectId
  const rawEasProjectId =
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID ??
    (extra.eas && typeof extra.eas.projectId === 'string' ? extra.eas.projectId : null);

  const easProjectId =
    typeof rawEasProjectId === 'string' && rawEasProjectId.trim().length > 0
      ? rawEasProjectId.trim()
      : null;

  // Runtime environment detection
  const rawEnv = (process.env.NODE_ENV as string | undefined)?.toLowerCase();
  let environment: AppEnvConfig['environment'] = 'development';
  if (rawEnv === 'production') {
    environment = 'production';
  } else if (rawEnv === 'test') {
    environment = 'test';
  } else if (rawEnv === 'preview') {
    environment = 'preview';
  }

  return {
    cloudApiBaseUrl,
    easProjectId,
    environment,
  };
}

export const envConfig = getEnvConfig();
