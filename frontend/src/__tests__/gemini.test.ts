import { GeminiChatService } from '../services/geminiClient';
import { DEFAULT_GEMINI_TEST_MODEL } from '../services/connection';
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
      expect(url).toContain(`${DEFAULT_GEMINI_TEST_MODEL}:generateContent`);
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

  describe('Function Calling & Schedule Proposals', () => {
    it('parses functionCall for create_schedule_proposal into proposalPlan', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'AIzaSySecretGeminiKey123',
      });

      const mockProposalArgs = {
        title: 'Machine Learning Study Plan',
        explanation: 'Structured 3-day deep dive into ML fundamentals.',
        sessions: [
          {
            title: 'Linear Regression & Cost Functions',
            scheduled_at: '2026-11-25T14:00:00.000Z',
            duration_minutes: 60,
          },
          {
            title: 'Gradient Descent Optimization',
            scheduled_at: '2026-11-26T14:00:00.000Z',
            duration_minutes: 45,
          },
        ],
      };

      const mockResponse = {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'create_schedule_proposal',
                      args: mockProposalArgs,
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce(mockResponse);

      const result = await geminiService.generateResponse({
        prompt: 'Plan a 2-day study schedule for ML',
        isRouterEscalated: true,
        referenceTimeISO: '2026-11-24T12:00:00.000Z',
        timezone: 'America/New_York',
      });

      expect(result.success).toBe(true);
      expect(result.route).toBe('gemini');
      expect(result.proposalPlan).toBeDefined();
      expect(result.proposalPlan?.title).toBe('Machine Learning Study Plan');
      expect(result.proposalPlan?.sessions).toHaveLength(2);
      expect(result.proposalPlan?.sessions[0].scheduled_at).toBe('2026-11-25T14:00:00.000Z');
      expect(result.text).toBe('Structured 3-day deep dive into ML fundamentals.');

      // Verify request payload included tools and systemInstruction with reference time & timezone
      const [, options] = ((globalThis as any).fetch as jest.Mock).mock.calls[0];
      const parsedBody = JSON.parse(options.body);
      expect(parsedBody.tools).toBeDefined();
      expect(parsedBody.tools[0].functionDeclarations[0].name).toBe('create_schedule_proposal');
      expect(parsedBody.systemInstruction?.parts[0]?.text).toContain('Current reference time: 2026-11-24T12:00:00.000Z');
      expect(parsedBody.systemInstruction?.parts[0]?.text).toContain('Timezone: America/New_York');
    });

    it('returns proposalPlan: undefined when Gemini returns standard conversational text', async () => {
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
                parts: [{ text: 'Gravity is a fundamental interaction that causes mutual attraction between all things with mass or energy.' }],
              },
            },
          ],
        }),
      };
      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce(mockResponse);

      const result = await geminiService.generateResponse({
        prompt: 'Explain gravity',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(true);
      expect(result.route).toBe('gemini');
      expect(result.proposalPlan).toBeUndefined();
      expect(result.text).toContain('Gravity is a fundamental interaction');
    });

    it('safely parses proposalPlan from JSON markdown code block fallback', async () => {
      mockedPrivacyPolicy.enforcePrivacyPolicy.mockResolvedValueOnce({
        allowed: true,
        strictModeActive: false,
        reason: 'Allowed',
      });
      mockedSecureStore.getItem.mockResolvedValueOnce({
        success: true,
        value: 'AIzaSySecretGeminiKey123',
      });

      const fallbackText = `Here is your schedule:
\`\`\`json
{
  "title": "Calculus Review",
  "explanation": "Review session for midterm exam.",
  "sessions": [
    {
      "title": "Derivatives Practice",
      "scheduled_at": "2026-11-25T10:00:00.000Z",
      "duration_minutes": 50
    }
  ]
}
\`\`\`
Let me know if you would like any adjustments!`;

      const mockResponse = {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: fallbackText }],
              },
            },
          ],
        }),
      };
      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce(mockResponse);

      const result = await geminiService.generateResponse({
        prompt: 'Schedule calculus review tomorrow',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(true);
      expect(result.route).toBe('gemini');
      expect(result.proposalPlan).toBeDefined();
      expect(result.proposalPlan?.title).toBe('Calculus Review');
      expect(result.proposalPlan?.sessions).toHaveLength(1);
      expect(result.proposalPlan?.sessions[0].title).toBe('Derivatives Practice');
      expect(result.text).toBe(fallbackText);
    });

    it('filters out malformed session items in proposalPlan', async () => {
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
                parts: [
                  {
                    functionCall: {
                      name: 'create_schedule_proposal',
                      args: {
                        title: 'Mixed Validity Plan',
                        explanation: 'Some items valid, some invalid',
                        sessions: [
                          { title: 'Valid 1', scheduled_at: '2026-11-25T14:00:00.000Z', duration_minutes: 45 },
                          { title: '', scheduled_at: '2026-11-25T15:00:00.000Z', duration_minutes: 45 },
                          { title: 'Invalid date', scheduled_at: 'not-a-date', duration_minutes: 45 },
                          { title: 'Zero duration', scheduled_at: '2026-11-25T16:00:00.000Z', duration_minutes: 0 },
                          { title: 'Negative duration', scheduled_at: '2026-11-25T17:00:00.000Z', duration_minutes: -10 },
                          { title: 'Valid 2', scheduled_at: '2026-11-25T18:00:00.000Z', duration_minutes: 60 },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce(mockResponse);

      const result = await geminiService.generateResponse({
        prompt: 'Plan some sessions',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(true);
      expect(result.proposalPlan).toBeDefined();
      expect(result.proposalPlan?.sessions).toHaveLength(2);
      expect(result.proposalPlan?.sessions[0].title).toBe('Valid 1');
      expect(result.proposalPlan?.sessions[1].title).toBe('Valid 2');
    });

    it('rejects proposalPlan if no valid sessions remain', async () => {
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
                parts: [
                  { text: 'I proposed some invalid sessions.' },
                  {
                    functionCall: {
                      name: 'create_schedule_proposal',
                      args: {
                        title: 'All Invalid Plan',
                        explanation: 'All sessions are bad',
                        sessions: [
                          { title: '  ', scheduled_at: '2026-11-25T14:00:00.000Z', duration_minutes: 45 },
                          { title: 'Bad Date', scheduled_at: 'invalid-iso-date', duration_minutes: 45 },
                          { title: 'Bad Duration', scheduled_at: '2026-11-25T14:00:00.000Z', duration_minutes: 0 },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
      ((globalThis as any).fetch as jest.Mock).mockResolvedValueOnce(mockResponse);

      const result = await geminiService.generateResponse({
        prompt: 'Plan invalid sessions',
        isRouterEscalated: true,
      });

      expect(result.success).toBe(true);
      expect(result.proposalPlan).toBeUndefined();
      expect(result.text).toContain('I proposed some invalid sessions.');
    });
  });
});
