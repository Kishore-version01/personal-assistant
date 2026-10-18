import {
  syncDeviceToken,
  notificationService,
  displayDeviceSyncNotification,
  setDeviceSyncNotificationHandler,
  getOrGenerateDeviceId,
  _resetDeviceIdCache,
} from '../services/notifications';
import { testCloudConnection } from '../services/connection';
import { SecureCredentialStore, STORAGE_KEYS, AppConfigStore, CONFIG_KEYS } from '../config/storage';

// Mutable mock state
let mockPlatformOS: 'ios' | 'android' | 'web' | 'unknown' = 'ios';
const mockAlert = jest.fn();
const mockToast = jest.fn();

// Mock react-native
jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    select: jest.fn((obj: Record<string, unknown>) => obj[mockPlatformOS]),
  },
  Alert: {
    alert: (...args: any[]) => mockAlert(...args),
  },
  ToastAndroid: {
    show: (...args: any[]) => mockToast(...args),
    SHORT: 0,
    LONG: 1,
  },
}));

// Mock expo and expo-device
jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));

jest.mock('expo-device', () => ({
  get isDevice() {
    return true;
  },
}));

// Mock expo-constants
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    installationId: 'mock-expo-installation-id-1234',
    appOwnership: 'standalone',
    executionEnvironment: 'standalone',
  },
  ExecutionEnvironment: {
    StoreClient: 'storeClient',
    Standalone: 'standalone',
  },
}));

// Mock expo-notifications
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  setNotificationChannelAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(),
  addNotificationReceivedListener: jest.fn(),
  addNotificationResponseReceivedListener: jest.fn(),
  AndroidImportance: { MAX: 5 },
  PermissionStatus: {
    GRANTED: 'granted',
    DENIED: 'denied',
    UNDETERMINED: 'undetermined',
  },
}));

// Mock storage
const inMemorySecureStore: Record<string, string> = {};
const inMemoryAppConfigStore: Record<string, string> = {};

jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(async (key: string) => ({
      success: true,
      value: inMemorySecureStore[key] ?? null,
    })),
    setItem: jest.fn(async (key: string, value: string) => {
      inMemorySecureStore[key] = value;
      return { success: true };
    }),
    deleteItem: jest.fn(async (key: string) => {
      delete inMemorySecureStore[key];
      return { success: true };
    }),
    isAvailable: jest.fn().mockResolvedValue(true),
  },
  AppConfigStore: {
    getItem: jest.fn(async (key: string) => inMemoryAppConfigStore[key] ?? null),
    setItem: jest.fn(async (key: string, value: string) => {
      inMemoryAppConfigStore[key] = value;
      return true;
    }),
    deleteItem: jest.fn(async (key: string) => {
      delete inMemoryAppConfigStore[key];
      return true;
    }),
  },
  STORAGE_KEYS: {
    GEMINI_API_KEY: 'pa_gemini_api_key',
    CLOUD_API_KEY: 'pa_cloud_api_key',
    RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
  },
  CONFIG_KEYS: {
    CLOUD_API_BASE_URL: 'pa_config_cloud_api_base_url',
    STRICT_PRIVACY_MODE: 'pa_config_strict_privacy_mode',
  },
}));

describe('Task 3: Device Push Token Sync & Handshake (deviceRegistration.test.ts)', () => {
  const originalFetch = globalThis.fetch;
  let mockConsoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPlatformOS = 'ios';
    _resetDeviceIdCache();
    setDeviceSyncNotificationHandler(null);
    notificationService.clearRegistrationCache();

    // Clear test store fixtures
    for (const k of Object.keys(inMemorySecureStore)) delete inMemorySecureStore[k];
    for (const k of Object.keys(inMemoryAppConfigStore)) delete inMemoryAppConfigStore[k];

    // Default configuration fixtures
    inMemorySecureStore[STORAGE_KEYS.CLOUD_API_KEY] = 'cloud_test_secret_key_789';
    inMemoryAppConfigStore[CONFIG_KEYS.CLOUD_API_BASE_URL] = 'http://192.168.1.50:8000';

    jest.mocked(SecureCredentialStore.getItem).mockImplementation(async (key: string) => ({
      success: true,
      value: inMemorySecureStore[key] ?? null,
    }));
    jest.mocked(SecureCredentialStore.setItem).mockImplementation(async (key: string, value: string) => {
      inMemorySecureStore[key] = value;
      return { success: true };
    });
    jest.mocked(SecureCredentialStore.deleteItem).mockImplementation(async (key: string) => {
      delete inMemorySecureStore[key];
      return { success: true };
    });

    jest.mocked(AppConfigStore.getItem).mockImplementation(async (key: string) => {
      return inMemoryAppConfigStore[key] ?? null;
    });
    jest.mocked(AppConfigStore.setItem).mockImplementation(async (key: string, value: string) => {
      inMemoryAppConfigStore[key] = value;
      return true;
    });
    jest.mocked(AppConfigStore.deleteItem).mockImplementation(async (key: string) => {
      delete inMemoryAppConfigStore[key];
      return true;
    });

    globalThis.fetch = jest.fn();
    mockConsoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    mockConsoleError.mockRestore();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  describe('1. Happy Path: Push Token Registration & Handshake', () => {
    it('successfully registers device push token to POST /api/v1/devices/register', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'registered',
          device_id: 'test-device-uuid-1',
          registered_at: '2026-10-18T09:00:00Z',
        }),
      });
      globalThis.fetch = mockFetch;

      const result = await syncDeviceToken({
        cloudUrl: 'http://192.168.1.50:8000',
        apiKey: 'cloud_test_secret_key_789',
        pushToken: 'ExponentPushToken[device_token_abc123]',
        deviceId: 'test-device-uuid-1',
        platform: 'ios',
      });

      expect(result.success).toBe(true);
      expect(result.deviceId).toBe('test-device-uuid-1');
      expect(result.registeredAt).toBe('2026-10-18T09:00:00Z');
      expect(result.statusCode).toBe(200);

      // Verify request payload and endpoint
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [calledUrl, calledOptions] = mockFetch.mock.calls[0];
      expect(calledUrl).toBe('http://192.168.1.50:8000/api/v1/devices/register');
      expect(calledOptions.method).toBe('POST');
      expect(calledOptions.headers['Content-Type']).toBe('application/json');
      expect(calledOptions.headers['Authorization']).toBe('Bearer cloud_test_secret_key_789');
      expect(calledOptions.headers['X-API-Key']).toBe('cloud_test_secret_key_789');

      const sentBody = JSON.parse(calledOptions.body);
      expect(sentBody).toEqual({
        device_id: 'test-device-uuid-1',
        push_token: 'ExponentPushToken[device_token_abc123]',
        platform: 'ios',
      });
    });

    it('generates and persists a stable UUID device_id when none is explicitly provided', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'registered',
          device_id: 'stored-or-generated-uuid',
          registered_at: '2026-10-18T09:30:00Z',
        }),
      });
      globalThis.fetch = mockFetch;

      const res1 = await syncDeviceToken({
        pushToken: 'ExponentPushToken[token_1]',
      });
      expect(res1.success).toBe(true);
      const firstGeneratedId = res1.deviceId;
      expect(firstGeneratedId).toBeDefined();
      expect(typeof firstGeneratedId).toBe('string');

      // Subsequent call reuses the same persisted device_id
      const res2 = await syncDeviceToken({
        pushToken: 'ExponentPushToken[token_2_rotated]',
      });
      expect(res2.success).toBe(true);

      const [firstUrl, firstOpts] = mockFetch.mock.calls[0];
      const [secondUrl, secondOpts] = mockFetch.mock.calls[1];
      const body1 = JSON.parse(firstOpts.body);
      const body2 = JSON.parse(secondOpts.body);
      expect(body1.device_id).toBe(body2.device_id);
    });

    it('resolves push token from secure store when no cached token or option token provided', async () => {
      inMemorySecureStore[STORAGE_KEYS.RECIPIENT_PUSH_TOKEN] = 'ExponentPushToken[stored_recipient_token]';

      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'registered',
          device_id: 'dev-123',
          registered_at: '2026-10-18T09:00:00Z',
        }),
      });
      globalThis.fetch = mockFetch;

      const result = await syncDeviceToken();
      expect(result.success).toBe(true);

      const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(sentBody.push_token).toBe('ExponentPushToken[stored_recipient_token]');
    });

    it('correctly maps platform across ios, android, web, and fallback unknown', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ status: 'registered', registered_at: '2026-10-18T09:00:00Z' }),
      });
      globalThis.fetch = mockFetch;

      mockPlatformOS = 'android';
      await syncDeviceToken({ pushToken: 'ExponentPushToken[android_token]' });
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).platform).toBe('android');

      mockPlatformOS = 'web';
      await syncDeviceToken({ pushToken: 'ExponentPushToken[web_token]' });
      expect(JSON.parse(mockFetch.mock.calls[1][1].body).platform).toBe('web');

      mockPlatformOS = 'unknown';
      await syncDeviceToken({ pushToken: 'ExponentPushToken[unknown_token]' });
      expect(JSON.parse(mockFetch.mock.calls[2][1].body).platform).toBe('unknown');
    });
  });

  describe('2. Handshake Connected to Cloud Health Verification (testCloudConnection)', () => {
    it('triggers device sync during testCloudConnection when health check succeeds and push token is available', async () => {
      const mockFetch = jest
        .fn()
        // First call: GET /health
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ status: 'healthy', service: 'cloud-backend' }),
        })
        // Second call: POST /api/v1/devices/register
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: 'registered',
            device_id: 'test-device-uuid-synced',
            registered_at: '2026-10-18T10:00:00Z',
          }),
        });
      globalThis.fetch = mockFetch;

      const res = await testCloudConnection('http://192.168.1.50:8000', 'cloud_test_secret_key_789', 5000, {
        pushToken: 'ExponentPushToken[synced_token]',
        deviceId: 'test-device-uuid-synced',
      });

      expect(res.success).toBe(true);
      expect(res.message).toContain('Cloud backend connected and healthy');
      expect(res.deviceSync).toBeDefined();
      expect(res.deviceSync?.success).toBe(true);
      expect(res.deviceSync?.deviceId).toBe('test-device-uuid-synced');

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[0][0]).toBe('http://192.168.1.50:8000/health');
      expect(mockFetch.mock.calls[0][1].method).toBe('GET');

      expect(mockFetch.mock.calls[1][0]).toBe('http://192.168.1.50:8000/api/v1/devices/register');
      expect(mockFetch.mock.calls[1][1].method).toBe('POST');
      const registerBody = JSON.parse(mockFetch.mock.calls[1][1].body);
      expect(registerBody.push_token).toBe('ExponentPushToken[synced_token]');
    });

    it('does not trigger device sync if push token is not available during cloud health test', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'healthy' }),
      });
      globalThis.fetch = mockFetch;

      const res = await testCloudConnection('http://192.168.1.50:8000');
      expect(res.success).toBe(true);
      expect(res.deviceSync).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('does not trigger device sync if GET /health check fails (e.g. 401 Unauthorized)', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 401,
      });
      globalThis.fetch = mockFetch;

      const res = await testCloudConnection('http://192.168.1.50:8000', 'bad_key', 5000, {
        pushToken: 'ExponentPushToken[token_wont_send]',
      });

      expect(res.success).toBe(false);
      expect(res.deviceSync).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('device sync failure does not crash or invalidate successful cloud health check', async () => {
      const mockFetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ status: 'healthy' }),
        })
        .mockRejectedValueOnce(new TypeError('Network request failed'));
      globalThis.fetch = mockFetch;

      const res = await testCloudConnection('http://192.168.1.50:8000', 'valid_key', 5000, {
        pushToken: 'ExponentPushToken[token_fail_sync]',
      });

      expect(res.success).toBe(true);
      expect(res.deviceSync?.success).toBe(false);
      expect(res.deviceSync?.isNetworkError).toBe(true);
    });
  });

  describe('3. Offline & Network Disconnect Handling (Network Resilience & Graceful Fallback)', () => {
    it('detects network unavailability, displays user-friendly popup, and logs error without crashing', async () => {
      const customNotifier = jest.fn();
      setDeviceSyncNotificationHandler(customNotifier);

      const result = await syncDeviceToken({
        pushToken: 'ExponentPushToken[offline_token]',
        checkConnectivity: () => false, // Detected offline
      });

      expect(result.success).toBe(false);
      expect(result.isNetworkError).toBe(true);
      expect(result.isOffline).toBe(true);
      expect(result.error).toContain('Network unavailable');

      // Assert non-blocking notification displayed
      expect(customNotifier).toHaveBeenCalledTimes(1);
      const [title, message] = customNotifier.mock.calls[0];
      expect(title).toBe('Network Unavailable');
      expect(message).toContain('offline');

      // Assert Rule 4 diagnostic logging with console.error: operation, timestamp, exceptionType
      expect(mockConsoleError).toHaveBeenCalledWith(
        expect.stringContaining('[device_registration]'),
        expect.objectContaining({
          operation: 'device_registration',
          timestamp: expect.any(String),
          exceptionType: 'NetworkOfflineError',
        })
      );

      // Verify no network call was attempted while offline
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('displays non-blocking Alert.alert in React Native when no custom notification handler is set', async () => {
      await syncDeviceToken({
        pushToken: 'ExponentPushToken[alert_token]',
        checkConnectivity: () => false,
      });

      expect(mockAlert).toHaveBeenCalledTimes(1);
      const [title, message] = mockAlert.mock.calls[0];
      expect(title).toBe('Network Unavailable');
      expect(message).toContain('offline');
    });

    it('displays Android Toast on Android platform when available', async () => {
      mockPlatformOS = 'android';

      await syncDeviceToken({
        pushToken: 'ExponentPushToken[android_toast_token]',
        checkConnectivity: () => false,
      });

      expect(mockToast).toHaveBeenCalledTimes(1);
      expect(mockToast.mock.calls[0][0]).toContain('Network Unavailable');
    });

    it('handles network drop / connection failure gracefully without throwing', async () => {
      const customNotifier = jest.fn();
      setDeviceSyncNotificationHandler(customNotifier);

      globalThis.fetch = jest.fn().mockRejectedValueOnce(new TypeError('Failed to fetch (ECONNREFUSED)'));

      const result = await syncDeviceToken({
        pushToken: 'ExponentPushToken[dropped_connection_token]',
      });

      expect(result.success).toBe(false);
      expect(result.isNetworkError).toBe(true);
      expect(result.error).toContain('Network unavailable or failed to connect');

      expect(customNotifier).toHaveBeenCalledWith(
        'Connection Failed',
        expect.stringContaining('Could not reach cloud server')
      );

      expect(mockConsoleError).toHaveBeenCalledWith(
        expect.stringContaining('[device_registration]'),
        expect.objectContaining({
          operation: 'device_registration',
          timestamp: expect.any(String),
          exceptionType: 'TypeError',
        })
      );
    });

    it('handles request timeouts (AbortError) gracefully', async () => {
      const customNotifier = jest.fn();
      setDeviceSyncNotificationHandler(customNotifier);

      const timeoutError = new Error('The user aborted a request.');
      timeoutError.name = 'AbortError';
      globalThis.fetch = jest.fn().mockRejectedValueOnce(timeoutError);

      const result = await syncDeviceToken({
        pushToken: 'ExponentPushToken[timeout_token]',
        timeoutMs: 3000,
      });

      expect(result.success).toBe(false);
      expect(result.isNetworkError).toBe(true);
      expect(result.error).toContain('timed out after 3 seconds');

      expect(mockConsoleError).toHaveBeenCalledWith(
        expect.stringContaining('[device_registration]'),
        expect.objectContaining({
          operation: 'device_registration',
          timestamp: expect.any(String),
          exceptionType: 'TimeoutError',
        })
      );
    });

    it('preserves application state and allows the user to retry once connectivity is restored', async () => {
      // 1. Initial attempt fails due to connection drop
      globalThis.fetch = jest.fn().mockRejectedValueOnce(new Error('Network offline'));
      const failResult = await syncDeviceToken({
        pushToken: 'ExponentPushToken[retry_token_123]',
      });
      expect(failResult.success).toBe(false);

      // 2. Connectivity restored: user retries and registration succeeds
      globalThis.fetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'registered',
          device_id: 'test-retry-id',
          registered_at: '2026-10-18T11:00:00Z',
        }),
      });

      const retryResult = await syncDeviceToken({
        pushToken: 'ExponentPushToken[retry_token_123]',
      });
      expect(retryResult.success).toBe(true);
      expect(retryResult.registeredAt).toBe('2026-10-18T11:00:00Z');
    });
  });

  describe('4. Backend Rejection & HTTP Error Responses', () => {
    it('handles HTTP 401 Unauthorized when cloud API key is invalid', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 401,
      });

      const result = await syncDeviceToken({
        pushToken: 'ExponentPushToken[unauthorized_token]',
        apiKey: 'invalid_expired_cloud_key',
      });

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.error).toContain('Cloud rejected device registration (HTTP 401)');

      expect(mockConsoleError).toHaveBeenCalledWith(
        expect.stringContaining('[device_registration]'),
        expect.objectContaining({
          operation: 'device_registration',
          timestamp: expect.any(String),
          exceptionType: 'HttpAuthenticationError',
          statusCode: 401,
        })
      );
    });

    it('handles HTTP 400 / 422 Validation Error when push token format is invalid', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 400,
      });

      const result = await syncDeviceToken({
        pushToken: 'InvalidTokenFormat',
      });

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(400);

      expect(mockConsoleError).toHaveBeenCalledWith(
        expect.stringContaining('[device_registration]'),
        expect.objectContaining({
          operation: 'device_registration',
          timestamp: expect.any(String),
          exceptionType: 'HttpValidationError',
          statusCode: 400,
        })
      );
    });

    it('handles HTTP 500 Server Error without crashing', async () => {
      globalThis.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 500,
      });

      const result = await syncDeviceToken({
        pushToken: 'ExponentPushToken[token]',
      });

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(500);

      expect(mockConsoleError).toHaveBeenCalledWith(
        expect.stringContaining('[device_registration]'),
        expect.objectContaining({
          operation: 'device_registration',
          timestamp: expect.any(String),
          exceptionType: 'HttpServerError',
          statusCode: 500,
        })
      );
    });
  });

  describe('5. Edge Cases & Privacy Invariants', () => {
    it('fails fast when no push token is available in options, memory, or storage', async () => {
      inMemorySecureStore[STORAGE_KEYS.RECIPIENT_PUSH_TOKEN] = '';

      const result = await syncDeviceToken({
        pushToken: '',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('No push token available to register');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('fails fast when cloud base URL is empty or invalid', async () => {
      inMemoryAppConfigStore[CONFIG_KEYS.CLOUD_API_BASE_URL] = '';

      const result = await syncDeviceToken({
        cloudUrl: '',
        pushToken: 'ExponentPushToken[token]',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Cloud backend URL is not configured');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('rejects malformed URLs with appropriate validation error', async () => {
      const result = await syncDeviceToken({
        cloudUrl: 'not_a_valid_url',
        pushToken: 'ExponentPushToken[token]',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Malformed URL');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('respects notifyOnError: false option to suppress popup notifications', async () => {
      const customNotifier = jest.fn();
      setDeviceSyncNotificationHandler(customNotifier);

      await syncDeviceToken({
        pushToken: 'ExponentPushToken[token]',
        checkConnectivity: () => false,
        notifyOnError: false, // Suppressed
      });

      expect(customNotifier).not.toHaveBeenCalled();
      expect(mockAlert).not.toHaveBeenCalled();
    });

    it('SECURITY INVARIANT (Rule 1): Never exposes API keys, tokens, or credentials in error messages or logs', async () => {
      const sensitiveKey = 'SUPER_SECRET_CLOUD_KEY_XYZ_999';
      const sensitiveToken = 'ExponentPushToken[TOP_SECRET_USER_TOKEN]';

      globalThis.fetch = jest.fn().mockRejectedValueOnce(new TypeError('Network connection failed'));

      const result = await syncDeviceToken({
        apiKey: sensitiveKey,
        pushToken: sensitiveToken,
      });

      // Check returned error message
      expect(result.error).not.toContain(sensitiveKey);
      expect(result.error).not.toContain(sensitiveToken);

      // Check all console.error calls
      for (const call of mockConsoleError.mock.calls) {
        const loggedText = JSON.stringify(call);
        expect(loggedText).not.toContain(sensitiveKey);
        expect(loggedText).not.toContain(sensitiveToken);
      }

      // Check popup message
      if (mockAlert.mock.calls.length > 0) {
        const alertText = JSON.stringify(mockAlert.mock.calls);
        expect(alertText).not.toContain(sensitiveKey);
        expect(alertText).not.toContain(sensitiveToken);
      }
    });
  });
});
