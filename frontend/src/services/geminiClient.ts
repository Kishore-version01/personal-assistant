import { SecureCredentialStore, STORAGE_KEYS } from '../config/storage';
import { GEMINI_API_BASE_URL, DEFAULT_GEMINI_TEST_MODEL } from './connection';
import { privacyPolicyService } from './privacyPolicy';

export interface GeminiChatRequest {
  prompt: string;
  memoryContext?: string;
  isRouterEscalated: boolean; // MANDATORY: Must explicitly confirm router escalation
  timeoutMs?: number;
}

export interface GeminiChatResponse {
  success: boolean;
  text?: string;
  error?: string;
  route: 'gemini' | 'privacy_blocked' | 'error';
  statusCode?: number;
  debugTransmittedPrompt?: string; // Explicitly inspectable for development privacy auditing
}

/**
 * Direct, privacy-enforced Google Gemini REST inference client.
 *
 * CRITICAL PRIVACY & SECURITY RULES:
 * 1. MANDATORY PRIVACY CHECK: Every request MUST pass through PrivacyPolicyService.
 *    If Strict Privacy Mode is active or policy denies, the request aborts before any network attempt.
 * 2. Hardware-backed Credentials: Read directly from SecureCredentialStore.
 * 3. Never send API key or conversation data to the cloud backend.
 * 4. Never print raw prompts, memory text, or credentials in error messages or logs.
 */
export class GeminiChatService {
  /**
   * Sends an inference request to Google Gemini with mandatory privacy policy gating.
   */
  async generateResponse(request: GeminiChatRequest): Promise<GeminiChatResponse> {
    // 1. Mandatory Application-Level Privacy Enforcement Gate (Strict check: must be true)
    const privacyDecision = await privacyPolicyService.enforcePrivacyPolicy({
      target: 'gemini',
      isRouterEscalated: request.isRouterEscalated === true,
    });

    if (!privacyDecision.allowed) {
      return {
        success: false,
        route: 'privacy_blocked',
        error: privacyDecision.reason,
      };
    }

    // 2. Retrieve Gemini API key from SecureStore
    const keyResult = await SecureCredentialStore.getItem(STORAGE_KEYS.GEMINI_API_KEY);
    const apiKey = keyResult.value?.trim();

    if (!apiKey) {
      return {
        success: false,
        route: 'error',
        error: 'Google Gemini API key is not configured. Please add your key in Settings.',
      };
    }

    // 3. Construct minimal prompt incorporating strictly bounded memory context (if present)
    let promptText = request.prompt.trim();
    if (request.memoryContext && request.memoryContext.trim().length > 0) {
      promptText = `${request.memoryContext.trim()}\n\nUser Question: ${promptText}`;
    }

    const endpoint = `${GEMINI_API_BASE_URL}/${DEFAULT_GEMINI_TEST_MODEL}:generateContent`;
    const timeoutMs = request.timeoutMs ?? 15000;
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
          contents: [
            {
              role: 'user',
              parts: [{ text: promptText }],
            },
          ],
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 1024,
          },
        }),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        if (response.status === 400 || response.status === 401 || response.status === 403) {
          return {
            success: false,
            route: 'error',
            statusCode: response.status,
            error: `Gemini API authentication failed (HTTP ${response.status}). Please check your API key in Settings.`,
          };
        }
        if (response.status === 429) {
          return {
            success: false,
            route: 'error',
            statusCode: 429,
            error: 'Gemini rate limit exceeded. Please try again shortly.',
          };
        }
        return {
          success: false,
          route: 'error',
          statusCode: response.status,
          error: `Gemini returned error response (HTTP ${response.status}).`,
        };
      }

      const json = await response.json();
      const generatedText = json?.candidates?.[0]?.content?.parts?.[0]?.text;

      if (!generatedText || typeof generatedText !== 'string') {
        return {
          success: false,
          route: 'error',
          error: 'Gemini returned an empty or malformed response structure.',
        };
      }

      return {
        success: true,
        route: 'gemini',
        text: generatedText.trim(),
        statusCode: 200,
        debugTransmittedPrompt: promptText,
      };
    } catch (err) {
      clearTimeout(timeoutId);
      const isAbort = err instanceof Error && err.name === 'AbortError';
      return {
        success: false,
        route: 'error',
        error: isAbort
          ? 'Gemini request timed out after 15 seconds.'
          : 'Network error communicating with Google Gemini. Check your connection.',
      };
    }
  }
}

export const geminiChatService = new GeminiChatService();
