import { AppConfigStore, CONFIG_KEYS } from '../config/storage';

export interface PrivacyEvaluationRequest {
  target: 'gemini' | 'cloud' | 'local';
  payloadDescription?: string;
  isRouterEscalated: boolean; // MANDATORY: Must explicitly confirm escalation
}

export interface PrivacyPolicyDecision {
  allowed: boolean;
  strictModeActive: boolean;
  reason: string;
}

/**
 * Centralized, application-enforced privacy policy gatekeeper.
 *
 * CRITICAL PRIVACY INVARIANTS:
 * 1. Default to ON (Strict Privacy Mode is enabled on fresh installation).
 * 2. Fail Closed: If the setting cannot be read or storage errors occur,
 *    evaluation immediately defaults to DENY (Strict Privacy Mode enforced).
 * 3. Centralized Enforcement: Any external AI reasoning or cloud transmission
 *    path in the application must pass through this evaluator.
 * 4. Zero Automatic Leaks: Personal messages, memories, and reminders are
 *    never transmitted externally when Strict Privacy Mode is active.
 */
export class PrivacyPolicyService {
  /**
   * Reads whether Strict Privacy Mode is currently active.
   * Defaults to TRUE if not explicitly configured or on storage failure (fail-closed).
   */
  async isStrictPrivacyModeEnabled(): Promise<boolean> {
    try {
      const stored = await AppConfigStore.getItem(CONFIG_KEYS.STRICT_PRIVACY_MODE);
      if (stored === null || stored === undefined) {
        // Fresh install default is ON
        return true;
      }
      return stored === 'true' || stored === 'enabled';
    } catch {
      // Storage read failure: fail-closed to preserve privacy
      return true;
    }
  }

  /**
   * Updates the Strict Privacy Mode preference.
   *
   * @param enabled boolean indicating whether strict privacy should be active.
   * @returns boolean indicating whether the preference was saved successfully.
   */
  async setStrictPrivacyMode(enabled: boolean): Promise<boolean> {
    try {
      const value = enabled ? 'true' : 'false';
      return await AppConfigStore.setItem(CONFIG_KEYS.STRICT_PRIVACY_MODE, value);
    } catch {
      return false;
    }
  }

  /**
   * Centralized policy enforcement gate.
   * Evaluates whether an outgoing operation is permitted under current privacy rules.
   */
  async enforcePrivacyPolicy(request: PrivacyEvaluationRequest): Promise<PrivacyPolicyDecision> {
    // 1. Local requests are always permitted
    if (request.target === 'local') {
      return {
        allowed: true,
        strictModeActive: false,
        reason: 'Local on-device processing is fully permitted without network transmission.',
      };
    }

    // 2. Evaluate Strict Privacy Mode setting
    const isStrictActive = await this.isStrictPrivacyModeEnabled();

    if (isStrictActive) {
      return {
        allowed: false,
        strictModeActive: true,
        reason:
          'Strict Privacy Mode is active. Outgoing communication to external AI providers or cloud services is strictly blocked.',
      };
    }

    // 3. Even when Strict Privacy Mode is OFF:
    // External AI reasoning is only permitted if explicitly escalated by the deterministic router
    if (request.target === 'gemini') {
      if (request.isRouterEscalated === false) {
        return {
          allowed: false,
          strictModeActive: false,
          reason:
            'External AI reasoning denied: Request can be handled locally by the deterministic engine without external escalation.',
        };
      }

      return {
        allowed: true,
        strictModeActive: false,
        reason:
          'Strict Privacy Mode is off and request was escalated by deterministic router. Minimal context transmission permitted.',
      };
    }

    if (request.target === 'cloud') {
      return {
        allowed: true,
        strictModeActive: false,
        reason:
          'Strict Privacy Mode is off. Approved cloud communication is permitted.',
      };
    }

    // Default catch-all
    return {
      allowed: false,
      strictModeActive: isStrictActive,
      reason: `Unauthorized transmission target: '${request.target}'.`,
    };
  }
}

export const privacyPolicyService = new PrivacyPolicyService();
