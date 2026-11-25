import { SecureCredentialStore, STORAGE_KEYS } from '../config/storage';
import { GEMINI_API_BASE_URL, DEFAULT_GEMINI_TEST_MODEL } from './connection';
import { privacyPolicyService } from './privacyPolicy';

export interface ProposedSessionItem {
  title: string;
  scheduled_at: string; // ISO-8601 UTC
  duration_minutes: number;
}

export interface ProposedSchedulePlan {
  title: string;
  explanation: string;
  sessions: ProposedSessionItem[];
}

export interface GeminiChatRequest {
  prompt: string;
  memoryContext?: string;
  isRouterEscalated: boolean; // MANDATORY: Must explicitly confirm router escalation
  timeoutMs?: number;
  referenceTimeISO?: string;
  timezone?: string;
}

export interface GeminiChatResponse {
  success: boolean;
  text?: string;
  error?: string;
  route: 'gemini' | 'privacy_blocked' | 'error';
  statusCode?: number;
  debugTransmittedPrompt?: string; // Explicitly inspectable for development privacy auditing
  proposalPlan?: ProposedSchedulePlan;
}

export const CREATE_SCHEDULE_PROPOSAL_TOOL = {
  functionDeclarations: [
    {
      name: 'create_schedule_proposal',
      description: 'Propose a structured schedule or study plan consisting of one or more timed sessions.',
      parameters: {
        type: 'OBJECT',
        properties: {
          title: {
            type: 'STRING',
            description: 'A descriptive title for the overall plan or schedule.',
          },
          explanation: {
            type: 'STRING',
            description: 'Conversational explanation of the schedule and why it was structured this way.',
          },
          sessions: {
            type: 'ARRAY',
            description: 'The list of scheduled session items.',
            items: {
              type: 'OBJECT',
              properties: {
                title: {
                  type: 'STRING',
                  description: 'The specific topic or activity for this session.',
                },
                scheduled_at: {
                  type: 'STRING',
                  description: 'ISO-8601 UTC formatted datetime string when the session starts (e.g. 2026-11-25T14:00:00.000Z).',
                },
                duration_minutes: {
                  type: 'INTEGER',
                  description: 'Duration of the session in minutes.',
                },
              },
              required: ['title', 'scheduled_at', 'duration_minutes'],
            },
          },
        },
        required: ['title', 'explanation', 'sessions'],
      },
    },
  ],
};

export function validateAndFilterProposalPlan(raw: any): ProposedSchedulePlan | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  if (typeof raw.title !== 'string') return undefined;
  if (!Array.isArray(raw.sessions)) return undefined;

  const validSessions: ProposedSessionItem[] = raw.sessions.filter((item: any) => {
    return (
      item &&
      typeof item === 'object' &&
      typeof item.title === 'string' &&
      item.title.trim().length > 0 &&
      typeof item.scheduled_at === 'string' &&
      !isNaN(new Date(item.scheduled_at).getTime()) &&
      typeof item.duration_minutes === 'number' &&
      item.duration_minutes > 0
    );
  });

  if (validSessions.length === 0) {
    return undefined;
  }

  return {
    ...raw,
    title: raw.title,
    explanation: typeof raw.explanation === 'string' ? raw.explanation : (raw.explanation ?? ''),
    sessions: validSessions,
  };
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

    const referenceTimeISO = request.referenceTimeISO ?? new Date().toISOString();
    const timezone = request.timezone ?? (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC') ?? 'UTC';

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
          tools: [CREATE_SCHEDULE_PROPOSAL_TOOL],
          systemInstruction: {
            parts: [
              {
                text: `Current reference time: ${referenceTimeISO} (Timezone: ${timezone}). When the user requests scheduling, study routines, or multi-event plans, use the create_schedule_proposal tool to propose concrete sessions with ISO-8601 UTC timestamps.`,
              },
            ],
          },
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
        if (response.status === 503) {
          return {
            success: false,
            route: 'error',
            statusCode: 503,
            error: 'Gemini servers are experiencing high demand right now. Please try again in a moment.',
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
      const parts = json?.candidates?.[0]?.content?.parts || [];

      let proposalPlan: ProposedSchedulePlan | undefined = undefined;
      let textPart: string | undefined = undefined;

      for (const part of parts) {
        if (part?.functionCall && part.functionCall.name === 'create_schedule_proposal') {
          proposalPlan = validateAndFilterProposalPlan(part.functionCall.args);
        }
        if (typeof part?.text === 'string') {
          textPart = textPart ? `${textPart}\n${part.text}` : part.text;
        }
      }

      // JSON markdown code block fallback parsing
      if (!proposalPlan && textPart) {
        const jsonMatch = textPart.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
        const potentialJson = jsonMatch ? jsonMatch[1] : textPart;
        try {
          const parsed = JSON.parse(potentialJson.trim());
          proposalPlan = validateAndFilterProposalPlan(parsed);
        } catch {
          // Ignore JSON parse errors - text remains normal conversational text
        }
      }

      const responseText = textPart?.trim() || proposalPlan?.explanation || '';

      if (!responseText && !proposalPlan) {
        return {
          success: false,
          route: 'error',
          error: 'Gemini returned an empty or malformed response structure.',
        };
      }

      return {
        success: true,
        route: 'gemini',
        text: responseText,
        proposalPlan,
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
