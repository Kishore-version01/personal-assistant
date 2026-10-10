import {
  validateCloudUrl,
  testGeminiConnection,
  testCloudConnection,
  GEMINI_API_BASE_URL,
  DEFAULT_GEMINI_TEST_MODEL,
} from '../services/connection';
import { SecureCredentialStore, STORAGE_KEYS } from '../config/storage';

// Mock SecureCredentialStore
jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    deleteItem: jest.fn(),
  },
  STORAGE_KEYS: {
    GEMINI_API_KEY: 'pa_gemini_api_key',
    CLOUD_API_KEY: 'pa_cloud_api_key',
    RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
  },
}));

declare const global: any;

describe('Connection Services (connection.ts)', () => {
  const mockedSecureStore = jest.mocked(SecureCredentialStore);

  // Store original fetch
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    globalThis.fetch = jest.fn();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  describe('validateCloudUrl', () => {
    it('accepts and normalizes valid HTTP and HTTPS URLs', () => {
      const res1 = validateCloudUrl('http://192.168.1.50:8000');
      expect(res1.isValid).toBe(true);
      expect(res1.normalizedUrl).toBe('http://192.168.1.50:8000');

      const res2 = validateCloudUrl('https://api.myassistant.cloud///');
      expect(res2.isValid).toBe(true);
      expect(res2.normalizedUrl).toBe('https://api.myassistant.cloud');
    });

    it('rejects malformed, non-HTTP, and empty URLs', () => {
      expect(validateCloudUrl('').isValid).toBe(false);
      expect(validateCloudUrl('   ').isValid).toBe(false);
      expect(validateCloudUrl('not-a-url').isValid).toBe(false);
      expect(validateCloudUrl('ftp://server.local').isValid).toBe(false);
      expect(validateCloudUrl(null).isValid).toBe(false);
    });

    it('warns when unencrypted HTTP is used on non-loopback destinations', () => {
      const res = validateCloudUrl('http://192.168.1.100:8000');
      expect(res.isValid).toBe(true);
      expect(res.warning).toContain('Using unencrypted HTTP');
    });

    it('provides a helpful device note when localhost is used', () => {
      const res = validateCloudUrl('http://localhost:8000');
      expect(res.isValid).toBe(true);
      expect(res.warning).toContain('On physical devices, "localhost" refers to the phone itself');
    });
  });

  describe('testGeminiConnection', () => {
    it('fails with clear error if Gemini API key is missing', async () => {
      mockedSecureStore.getItem.mockResolvedValueOnce({ success: true, value: null });

      const res = await testGeminiConnection();

      expect(res.success).toBe(false);
      expect(res.error).toContain('Gemini API key is missing');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('successfully connects to Google Gemini with valid credentials', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: 'pong' }] } }],
        }),
      });
      global.fetch = mockFetch;

      const res = await testGeminiConnection('AIzaSyValidTestKey');

      expect(res.success).toBe(true);
      expect(res.message).toContain('Connected to Google Gemini successfully');
      expect(res.message).toContain(DEFAULT_GEMINI_TEST_MODEL);

      // Verify Google Gemini endpoint and headers
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [calledUrl, calledOptions] = mockFetch.mock.calls[0];
      expect(calledUrl).toBe(
        `${GEMINI_API_BASE_URL}/${DEFAULT_GEMINI_TEST_MODEL}:generateContent`
      );
      expect(calledOptions.headers['x-goog-api-key']).toBe('AIzaSyValidTestKey');
      expect(calledOptions.headers['Content-Type']).toBe('application/json');

      // Verify minimal token usage payload
      const body = JSON.parse(calledOptions.body);
      expect(body.generationConfig.maxOutputTokens).toBe(1);
    });

    it('handles invalid credentials (HTTP 400 / 401 / 403) with clear guidance', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 403,
      });

      const res = await testGeminiConnection('AIzaSyInvalidKey');

      expect(res.success).toBe(false);
      expect(res.error).toContain('Gemini rejected the API key (HTTP 403)');
    });

    it('handles rate limits (HTTP 429) gracefully', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 429,
      });

      const res = await testGeminiConnection('AIzaSyKey');

      expect(res.success).toBe(false);
      expect(res.error).toContain('Gemini rate limit reached (HTTP 429)');
    });

    it('handles network timeouts via AbortError', async () => {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      global.fetch = jest.fn().mockRejectedValueOnce(abortError);

      const res = await testGeminiConnection('AIzaSyKey');

      expect(res.success).toBe(false);
      expect(res.error).toContain('Request timed out');
    });

    it('handles general network errors without crashing', async () => {
      global.fetch = jest.fn().mockRejectedValueOnce(new Error('Failed to fetch'));

      const res = await testGeminiConnection('AIzaSyKey');

      expect(res.success).toBe(false);
      expect(res.error).toContain('Network unavailable or failed to connect to Google Gemini');
    });

    it('SECURITY INVARIANT: Gemini key is sent only to Google and never to cloud backend', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      });
      global.fetch = mockFetch;

      await testGeminiConnection('AIzaSySecretGeminiKey');

      const [calledUrl] = mockFetch.mock.calls[0];
      expect(calledUrl.startsWith(GEMINI_API_BASE_URL)).toBe(true);
      expect(calledUrl).not.toContain('localhost');
      expect(calledUrl).not.toContain('/api/v1');
    });
  });

  describe('testCloudConnection', () => {
    it('fails with clear error if cloud URL is invalid or empty', async () => {
      const res = await testCloudConnection('');
      expect(res.success).toBe(false);
      expect(res.error).toContain('URL cannot be empty');
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('successfully connects to cloud service using the verified GET /health endpoint', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'healthy', service: 'cloud-service' }),
      });
      global.fetch = mockFetch;

      const res = await testCloudConnection('http://192.168.1.20:8000', 'cloud_test_key_123');

      expect(res.success).toBe(true);
      expect(res.message).toContain('Cloud backend connected and healthy');

      // Verify endpoint and authentication header
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [calledUrl, calledOptions] = mockFetch.mock.calls[0];
      expect(calledUrl).toBe('http://192.168.1.20:8000/health');
      expect(calledOptions.method).toBe('GET');
      expect(calledOptions.headers['X-API-Key']).toBe('cloud_test_key_123');
    });

    it('handles cloud authentication rejection (HTTP 401)', async () => {
      global.fetch = jest.fn().mockResolvedValueOnce({
        ok: false,
        status: 401,
      });

      const res = await testCloudConnection('http://192.168.1.20:8000', 'invalid_key');

      expect(res.success).toBe(false);
      expect(res.error).toContain('Cloud backend rejected authentication (HTTP 401)');
    });

    it('handles cloud network failure gracefully', async () => {
      global.fetch = jest.fn().mockRejectedValueOnce(new Error('Network request failed'));

      const res = await testCloudConnection('http://192.168.1.20:8000');

      expect(res.success).toBe(false);
      expect(res.error).toContain('Failed to connect to cloud backend');
    });

    it('SECURITY INVARIANT: Cloud health check NEVER calls plan-commit or mutates state', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'healthy' }),
      });
      global.fetch = mockFetch;

      await testCloudConnection('http://192.168.1.20:8000');

      const [calledUrl, calledOptions] = mockFetch.mock.calls[0];
      expect(calledUrl).toBe('http://192.168.1.20:8000/health');
      expect(calledUrl).not.toContain('/commit');
      expect(calledOptions.method).toBe('GET');
    });

    it('SECURITY INVARIANT: Cloud API key is never transmitted to Google', async () => {
      const mockFetch = jest.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ status: 'healthy' }),
      });
      global.fetch = mockFetch;

      await testCloudConnection('https://api.myassistant.app', 'sensitive_cloud_key');

      const [calledUrl, calledOptions] = mockFetch.mock.calls[0];
      expect(calledUrl).not.toContain('googleapis.com');
      expect(calledOptions.headers['X-API-Key']).toBe('sensitive_cloud_key');
      expect(calledOptions.headers['x-goog-api-key']).toBeUndefined();
    });
  });
});
