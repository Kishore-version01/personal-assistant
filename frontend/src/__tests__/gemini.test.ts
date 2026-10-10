import { GeminiChatService } from '../services/geminiClient';
import { SecureCredentialStore, STORAGE_KEYS } from '../config/storage';
import { privacyPolicyService } from '../services/privacyPolicy';

jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(),
  },
  STORAGE_KEYS: {
    GEMINI_API_KEY: 'pa_gemini_api_key',
  },
}));

jest.mock('../services/privacyPolicy', () => ({
  privacyPolicyService: {
    enforcePrivacyPolicy: jest.fn(),
  },
}));

describe('GeminiChatService (Privacy-Gated Gemini Client)', () => {
  const mockedSecureStore = jest.mocked(SecureCredentialStore);
  const mockedPrivacyPolicy = jest.mocked(privacyPolicyService);
  let geminiService: GeminiChatService;

  const originalFetch = (globalThis as any).fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    geminiService = new GeminiChatService();
    (globalThis as any).fetch = jest.fn();
  });

  afterAll(() => {
    (globalThis as any).fetch = originalFetch;
  });

  describe('Privacy Policy Gating', () => {
    it('SECURITY INVARIANT: Completely aborts without calling fetch when privacy policy denies', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: false,
        strictModeActive: true,
        reason: 'Strict Privacy Mode is active.',
      });

      const result = await geminiService.generateResponse({
        prompt: 'Explain general relativity',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(false);
      expect(result.route).toBe('privacy_blocked');
      expect(result.error).toContain('Strict Privacy Mode is active');
      // Verify zero network calls were made
      expect((globalThis as any).fetch).not.toHaveBeenCalled();
    });

    it('SECURITY INVARIANT: Completely aborts without calling fetch when isRouterEscalated is false', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: false,
        strictModeActive: false,
        reason: 'External AI reasoning denied: Request must have explicit router escalation authorization.',
      });

      const result = await geminiService.generateResponse({
        prompt: 'Remind me to study at 7 PM',
        isRouterEscalated: false, // NOT escalated by router
      });

      expect(result.success).toBe(false);
      expect(result.route).toBe('privacy_blocked');
      expect(result.error).toContain('explicit router escalation');
      expect((globalThis as any).fetch).not.toHaveBeenCalled();
    });
  });

  describe('Credential Handling', () => {
    it('returns error when Gemini API key is missing from SecureStore', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: null,
      });

      const result = await geminiService.generateResponse({
        prompt: 'Hello',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(false);
      expect(result.route).toBe('error');
      expect(result.error).toContain('Gemini API key is not configured');
      expect((globalThis as any).fetch).not.toHaveBeenCalled();
    });
  });

  describe('Successful Inference & Network Mocks', () => {
    it('calls Gemini endpoint with proper header and returns text on success', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'AIzaSySecretGeminiKey123',
      });

      const mockResponse = {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: 'Photosynthesis is the process used by plants...' }],
              },
            },
          ],
        }),
      };
      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce(mockResponse);

      const result = await geminiService.generateResponse({
        prompt: 'What is photosynthesis?',
        memoryContext: 'Relevant user preferences: prefers simple explanations',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(true);
      expect(result.route).toBe('gemini');
      expect(result.text).toContain('Photosynthesis is the process');

      expect((globalThis as any).fetch).toHaveBeenCalledTimes(1);
      const [url, options] = ((globalThis as any).fetch as jest.Mock).mock.calls[0];
      expect(url).toContain('gemini-1.5-flash:generateContent');
      expect(options.headers['x-goog-api-key']).toBe('AIzaSySecretGeminiKey123');
      expect(options.body).toContain('prefers simple explanations');
    });
  });

  describe('Error Scenarios & Resilience', () => {
    it('handles 401/403 authentication error without leaking keys', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'InvalidKey',
      });

      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 401,
      });

      const result = await geminiService.generateResponse({
        prompt: 'Test prompt',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.error).toContain('authentication failed');
      expect(result.error).not.toContain('InvalidKey');
    });

    it('handles 429 rate limit errors gracefully', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'ValidKey',
      });

      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 429,
      });

      const result = await geminiService.generateResponse({
        prompt: 'Test prompt',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(429);
      expect(result.error).toContain('rate limit exceeded');
    });

    it('handles timeout (AbortError) safely', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'ValidKey',
      });

      const abortError = new Error('The user aborted a request.');
      abortError.name = 'AbortError';
      ((globalThis as any).fetch as jest.Mock).mockRejectedValueOnce(abortError);

      const result = await geminiService.generateResponse({
        prompt: 'Test prompt',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('timed out');
    });

    it('handles malformed JSON structure gracefully', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'ValidKey',
      });

      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ candidates: [] }), // missing content parts
      });

      const result = await geminiService.generateResponse({
        prompt: 'Test prompt',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('malformed response structure');
    });
  });
});
