import { SecureCredentialStore, STORAGE_KEYS } from '../config/storage';
import type { DeviceSyncResult } from './notifications';

export interface UrlValidationResult {
  isValid: boolean;
  normalizedUrl: string | null;
  warning?: string;
  error?: string;
}

export interface ConnectionTestResult {
  success: boolean;
  message?: string;
  error?: string;
  statusCode?: number;
  deviceSync?: DeviceSyncResult;
}

/**
 * Supported Gemini inference models for connectivity verification and inference.
 */
export const DEFAULT_GEMINI_TEST_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-2.5-flash',
];
export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

/**
 * Validates and normalizes cloud backend base URLs.
 *
 * Rules:
 * - Requires http: or https: protocol.
 * - Trims accidental whitespace and trailing slashes.
 * - Rejects malformed or non-http URLs.
 * - Issues a warning when plain HTTP is used on non-loopback addresses.
 */
export function validateCloudUrl(rawUrl: unknown): UrlValidationResult {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return {
      isValid: false,
      normalizedUrl: null,
      error: 'URL cannot be empty.',
    };
  }

  const trimmed = rawUrl.trim();
  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      isValid: false,
      normalizedUrl: null,
      error: 'Malformed URL. Please include protocol, e.g. http://192.168.1.10:8000 or https://api.example.com',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      isValid: false,
      normalizedUrl: null,
      error: 'Invalid protocol. URL must start with http:// or https://',
    };
  }

  // Strip trailing slashes
  const normalizedUrl = trimmed.replace(/\/+$/, '');

  let warning: string | undefined;

  // Plain HTTP warning for non-loopback hosts
  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '10.0.2.2'; // Android emulator alias for host loopback

  if (parsed.protocol === 'http:' && !isLoopback) {
    warning = 'Using unencrypted HTTP. Only use for local LAN testing; HTTPS is required for production.';
  } else if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') {
    warning =
      'Note: On physical devices, "localhost" refers to the phone itself. Use your computer’s LAN IP (e.g. 192.168.x.x) or an Expo tunnel.';
  }

  return {
    isValid: true,
    normalizedUrl,
    warning,
  };
}

/**
 * Tests direct connectivity to Google Gemini API using the official endpoint.
 *
 * Security:
 * - Uses minimal token consumption (1 token max).
 * - Transmits API key directly to Google via x-goog-api-key header.
 * - NEVER sends the Gemini key to the cloud backend.
 * - NEVER logs or exposes the key in error details.
 */
export async function testGeminiConnection(
  explicitKey?: string,
  model = DEFAULT_GEMINI_TEST_MODEL,
  timeoutMs = 15000
): Promise<ConnectionTestResult> {
  let apiKey = explicitKey?.trim();

  // If no explicit key passed, read from SecureStore
  if (!apiKey) {
    const stored = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);
    apiKey = stored?.value?.trim() ?? undefined;
  }

  if (!apiKey) {
    return {
      success: false,
      error: 'Gemini API key is missing. Please enter and save an API key first.',
    };
  }

  const modelsToTry = [model, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== model)];
  let lastErrorResult: ConnectionTestResult | null = null;

  for (const currentModel of modelsToTry) {
    const endpoint = `${GEMINI_API_BASE_URL}/${currentModel}:generateContent`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
          generationConfig: { maxOutputTokens: 1 },
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (response.ok) {
        return {
          success: true,
          statusCode: response.status,
          message: `Connected to Google Gemini successfully (${currentModel}).`,
        };
      }

      const errJson =
        typeof response.json === 'function' ? await response.json().catch(() => null) : null;
      const detail = errJson?.error?.message;

      // If credentials rejected (400, 401, 403), do not retry other models (the key itself is invalid)
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        return {
          success: false,
          statusCode: response.status,
          error: detail
            ? `Gemini API error (HTTP ${response.status}): ${detail}`
            : `Gemini rejected the API key (HTTP ${response.status}). Please check that the key is valid and has Gemini API enabled.`,
        };
      }

      // If rate limited (429), return immediately
      if (response.status === 429) {
        return {
          success: false,
          statusCode: response.status,
          error: detail || 'Gemini rate limit reached (HTTP 429). Please wait before testing again.',
        };
      }

      // If 404 (model retired/unsupported) or 503 (model experiencing high demand), try next candidate model
      if (response.status === 404 || response.status === 503) {
        lastErrorResult = {
          success: false,
          statusCode: response.status,
          error:
            response.status === 503
              ? detail || 'Google servers are temporarily experiencing high demand (HTTP 503).'
              : detail || `Model ${currentModel} is not available (HTTP 404).`,
        };
        continue;
      }

      return {
        success: false,
        statusCode: response.status,
        error: detail
          ? `Gemini service error (HTTP ${response.status}): ${detail}`
          : `Gemini service returned an error (HTTP ${response.status}).`,
      };
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      if (
        err instanceof Error &&
        (err.name === 'AbortError' || err.message?.toLowerCase().includes('abort'))
      ) {
        return {
          success: false,
          error: `Request timed out after ${timeoutMs / 1000} seconds connecting to Gemini.`,
        };
      }

      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        error: `Network unavailable or failed to connect to Google Gemini (${msg}). Check your internet connection.`,
      };
    }
  }

  return (
    lastErrorResult ?? {
      success: false,
      error: 'Failed to connect to any supported Gemini models.',
    }
  );
}

/**
 * Tests connectivity to the cloud service using the verified GET /health endpoint.
 *
 * Security:
 * - Read-only operation against GET /health.
 * - NEVER calls POST /api/v1/plans/commit or mutates state.
 * - Passes X-API-Key header only if configured/provided.
 * - NEVER sends the cloud key to Google.
 */
export async function testCloudConnection(
  rawUrl: string,
  explicitApiKey?: string,
  timeoutMs = 10000,
  options?: {
    syncDevice?: boolean;
    pushToken?: string;
    deviceId?: string;
    customFetch?: typeof fetch;
  }
): Promise<ConnectionTestResult> {
  const validation = validateCloudUrl(rawUrl);
  if (!validation.isValid || !validation.normalizedUrl) {
    return {
      success: false,
      error: validation.error ?? 'Invalid cloud backend URL.',
    };
  }

  const normalizedUrl = validation.normalizedUrl;
  const endpoint = `${normalizedUrl}/health`;

  let apiKey = explicitApiKey?.trim();
  if (!apiKey) {
    const stored = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
    apiKey = stored?.value?.trim() ?? undefined;
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (apiKey) {
    headers['X-API-Key'] = apiKey;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = options?.customFetch ?? globalThis.fetch;

  try {
    const response = await fetchImpl(endpoint, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (response.ok) {
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      const statusText = typeof data.status === 'string' ? data.status : 'healthy';

      // Phase 4.6 Task 3: Trigger device sync during cloud health verification
      let deviceSyncResult: DeviceSyncResult | undefined;
      let service: typeof import('./notifications').notificationService | null = null;
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        service = require('./notifications').notificationService;
      } catch {
        service = null;
      }

      if (service) {
        const status = service.getStatus();
        const availableToken = options?.pushToken ?? status.token;

        if (availableToken || options?.syncDevice) {
          try {
            deviceSyncResult = await service.syncDeviceToken({
              cloudUrl: normalizedUrl,
              apiKey,
              pushToken: availableToken ?? undefined,
              deviceId: options?.deviceId,
              timeoutMs,
              customFetch: options?.customFetch,
            });
          } catch {
            // Non-blocking: device sync failure never crashes health check
          }
        }
      }

      return {
        success: true,
        statusCode: response.status,
        message: `Cloud backend connected and healthy (status: ${statusText}).`,
        ...(deviceSyncResult ? { deviceSync: deviceSyncResult } : {}),
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        success: false,
        statusCode: response.status,
        error: `Cloud backend rejected authentication (HTTP ${response.status}). Verify your X-API-Key.`,
      };
    }

    return {
      success: false,
      statusCode: response.status,
      error: `Cloud backend returned HTTP ${response.status}.`,
    };
  } catch (err: unknown) {
    clearTimeout(timeoutId);

    if (err instanceof Error && err.name === 'AbortError') {
      return {
        success: false,
        error: `Request timed out after ${timeoutMs / 1000} seconds connecting to cloud backend.`,
      };
    }

    return {
      success: false,
      error:
        'Failed to connect to cloud backend. Verify the host IP, port, and that both devices are on the same network.',
    };
  }
}
