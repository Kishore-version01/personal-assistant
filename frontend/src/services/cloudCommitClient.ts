import { envConfig } from '../config/env';
import { AppConfigStore, CONFIG_KEYS, SecureCredentialStore, STORAGE_KEYS } from '../config/storage';
import { LocalProposal, ProposedActionItem } from '../db';
import { validateCloudUrl } from './connection';
import { PrivacyPolicyService, privacyPolicyService } from './privacyPolicy';

/**
 * Outbound transport schema matching backend's StagedAction contract (shared/schemas/commit.py).
 * STRICT ALLOWLIST: Absolutely no conversation, memory, reasoning, or arbitrary fields.
 */
export interface OutboundStagedAction {
  action_id: string;
  action_type: 'create_scheduled_session';
  approval_id: string;
  task_name: string;
  start: string; // ISO-8601 UTC
  end: string; // ISO-8601 UTC
  duration_mins: number;
  recipient?: string | null;
}

/**
 * Outbound transport schema matching backend's CommitPlanRequest contract.
 */
export interface OutboundCommitPlanRequest {
  approval_id: string;
  actions: OutboundStagedAction[];
  recipient?: string | null;
  delivery_channel?: string | null;
}

/**
 * Backend response schema matching CommitPlanResponse (shared/schemas/commit.py).
 */
export interface BackendCommitPlanResponse {
  approval_id: string;
  sessions_created: number;
  is_idempotent_replay: boolean;
}

/**
 * High-level outcomes for a cloud commit operation.
 */
export type CloudCommitOutcome =
  | 'request_not_submitted' // Pre-flight check failed (validation, privacy, config)
  | 'server_accepted' // HTTP 201 Created or 200 OK (idempotent replay)
  | 'request_rejected' // HTTP 400, 401, 403, 409, 422
  | 'server_error' // HTTP 500, 502, 503, 504
  | 'outcome_unknown'; // Network timeout or dropped connection (ambiguous)

/**
 * Explicit delivery status attribution (Phase 4.6 Section 9).
 * Prevents collapsing server acceptance into false claims of delivery or user attention.
 */
export interface CloudDeliveryAttribution {
  serverPersisted: boolean;
  notificationProviderAccepted: boolean;
  deviceReceived: 'unknown' | 'no' | 'yes';
  userViewed: 'unknown' | 'no' | 'yes';
}

/**
 * Structured result of a cloud commit attempt.
 */
export interface CloudCommitResult {
  outcome: CloudCommitOutcome;
  approvalId: string;
  httpStatus?: number;
  sessionsCreated?: number;
  isIdempotentReplay?: boolean;
  error?: string;
  isAmbiguous?: boolean;
  delivery: CloudDeliveryAttribution;
  rawResponse?: unknown;
}

export interface CloudCommitClientOptions {
  baseUrl?: string | null;
  apiKey?: string | null;
  timeoutMs?: number;
  customFetch?: typeof fetch;
  privacyService?: PrivacyPolicyService;
}

export const DEFAULT_COMMIT_TIMEOUT_MS = 10000;

/**
 * Cloud Commit REST Client (Phase 4.6).
 *
 * Safe boundary client for submitting explicitly approved, schema-validated
 * ActionPlan workloads to the FastAPI backend (POST /api/v1/plans/commit).
 *
 * SAFETY INVARIANTS:
 * 1. Strict Privacy Mode Gate: Fails closed and blocks transmission before network calls.
 * 2. Human Approval Gate: Only proposals in 'approved' status with matching version can be submitted.
 * 3. Strict Allowlist: Outbound payloads contain ONLY approved schedule fields. Zero conversation,
 *    messages, memories, notes, or model reasoning traces are transmitted.
 * 4. Idempotency Preservation: approval_id serves as the stable idempotency key. Network timeouts
 *    produce 'outcome_unknown' without creating new IDs or claiming failure.
 * 5. Delivery Truthfulness: Distinguishes server persistence from notification delivery/receipt.
 * 6. Secret Sanitization: API keys are never logged, printed in error messages, or stored in plaintext.
 */
export class CloudCommitClient {
  private privacyService: PrivacyPolicyService;
  private customFetch?: typeof fetch;
  private defaultTimeoutMs: number;
  private explicitBaseUrl?: string | null;
  private explicitApiKey?: string | null;

  constructor(options: CloudCommitClientOptions = {}) {
    this.privacyService = options.privacyService ?? privacyPolicyService;
    this.customFetch = options.customFetch;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_COMMIT_TIMEOUT_MS;
    this.explicitBaseUrl = options.baseUrl;
    this.explicitApiKey = options.apiKey;
  }

  /**
   * Validates and returns the normalized backend base URL.
   */
  getValidatedBaseUrl(overrideUrl?: string | null): {
    isValid: boolean;
    normalizedUrl: string | null;
    error?: string;
  } {
    const rawUrl = overrideUrl ?? this.explicitBaseUrl ?? envConfig.cloudApiBaseUrl;
    if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
      return {
        isValid: false,
        normalizedUrl: null,
        error: 'Cloud backend base URL is not configured.',
      };
    }

    const validation = validateCloudUrl(rawUrl);
    if (!validation.isValid || !validation.normalizedUrl) {
      return {
        isValid: false,
        normalizedUrl: null,
        error: validation.error ?? 'Invalid cloud backend base URL.',
      };
    }

    return {
      isValid: true,
      normalizedUrl: validation.normalizedUrl,
    };
  }

  /**
   * Resolves the backend base URL from explicit options, AppConfigStore, or envConfig.
   */
  async resolveValidatedBaseUrl(): Promise<{
    isValid: boolean;
    normalizedUrl: string | null;
    error?: string;
  }> {
    if (this.explicitBaseUrl !== undefined) {
      return this.getValidatedBaseUrl(this.explicitBaseUrl);
    }

    let rawUrl: string | null = null;
    try {
      const storedUrl = await AppConfigStore.getItem(CONFIG_KEYS.CLOUD_API_BASE_URL);
      if (storedUrl && storedUrl.trim().length > 0) {
        rawUrl = storedUrl.trim();
      }
    } catch {
      // Ignore storage read error and fall back to envConfig
    }
    return this.getValidatedBaseUrl(rawUrl ?? envConfig.cloudApiBaseUrl);
  }

  /**
   * Builds and validates the minimal, schema-approved outbound request payload
   * from an approved proposal.
   *
   * STRICT ALLOWLIST:
   * Extracts ONLY approved schedule actions. Never includes conversation history,
   * messages, memories, user notes, or model thought traces.
   */
  buildCommitPayload(
    proposal: LocalProposal,
    expectedVersion: number
  ): { isValid: boolean; payload?: OutboundCommitPlanRequest; error?: string } {
    // 1. Verify proposal exists and status is approved
    if (!proposal || !proposal.id) {
      return { isValid: false, error: 'Proposal is missing or invalid.' };
    }

    if (proposal.status !== 'approved' && proposal.status !== 'executing') {
      return {
        isValid: false,
        error: `Cannot commit proposal in status '${proposal.status}'. Explicit human approval is required.`,
      };
    }

    // 2. Verify version match
    if (proposal.version !== expectedVersion) {
      return {
        isValid: false,
        error: `Version conflict: Proposal is at revision ${proposal.version}, but submission requested for revision ${expectedVersion}.`,
      };
    }

    // 3. Verify delivery method
    if (proposal.delivery_method !== 'cloud') {
      return {
        isValid: false,
        error: `Cannot submit local proposal to cloud (delivery_method: '${proposal.delivery_method}').`,
      };
    }

    // 4. Parse and validate proposed actions
    let rawActions: ProposedActionItem[];
    try {
      rawActions = JSON.parse(proposal.proposed_actions);
    } catch {
      return { isValid: false, error: 'Malformed proposed_actions JSON on proposal.' };
    }

    if (!Array.isArray(rawActions) || rawActions.length === 0) {
      return { isValid: false, error: 'Proposal contains no proposed actions.' };
    }

    const validatedActions: OutboundStagedAction[] = [];

    for (let i = 0; i < rawActions.length; i++) {
      const action = rawActions[i];

      // Contract rule: Backend POST /api/v1/plans/commit ONLY supports 'create_scheduled_session'
      if (action.action_type !== 'create_scheduled_session') {
        return {
          isValid: false,
          error: `Action at index ${i} has unsupported action_type '${action.action_type}'. Backend commit contract only supports 'create_scheduled_session'.`,
        };
      }

      if (!action.id || typeof action.id !== 'string') {
        return { isValid: false, error: `Action at index ${i} is missing a valid action_id.` };
      }

      const taskName = action.title?.trim();
      if (!taskName) {
        return { isValid: false, error: `Action at index ${i} is missing a valid task name / title.` };
      }

      const startDate = new Date(action.scheduled_at);
      if (isNaN(startDate.getTime())) {
        return { isValid: false, error: `Action at index ${i} has an invalid scheduled_at timestamp.` };
      }

      const durationMins = action.duration_mins;
      if (typeof durationMins !== 'number' || durationMins <= 0 || !Number.isInteger(durationMins)) {
        return { isValid: false, error: `Action at index ${i} must have a positive integer duration_mins.` };
      }

      const endDate = new Date(startDate.getTime() + durationMins * 60 * 1000);
      if (endDate.getTime() <= startDate.getTime()) {
        return { isValid: false, error: `Action at index ${i} end time must be strictly after start time.` };
      }

      validatedActions.push({
        action_id: action.id,
        action_type: 'create_scheduled_session',
        approval_id: proposal.id,
        task_name: taskName,
        start: startDate.toISOString(),
        end: endDate.toISOString(),
        duration_mins: durationMins,
        recipient: action.recipient ?? null,
      });
    }

    const payload: OutboundCommitPlanRequest = {
      approval_id: proposal.id,
      actions: validatedActions,
      recipient: validatedActions[0].recipient ?? null,
      delivery_channel: 'mobile',
    };

    return { isValid: true, payload };
  }

  /**
   * Submits an approved proposal to the backend cloud commit endpoint.
   *
   * @param proposal The approved LocalProposal record.
   * @param expectedVersion The exact version approved by the user.
   * @param options Per-request overrides.
   */
  async commitProposal(
    proposal: LocalProposal,
    expectedVersion: number,
    options: { timeoutMs?: number; explicitApiKey?: string } = {}
  ): Promise<CloudCommitResult> {
    const approvalId = proposal?.id ?? 'unknown';

    const defaultDelivery: CloudDeliveryAttribution = {
      serverPersisted: false,
      notificationProviderAccepted: false,
      deviceReceived: 'unknown',
      userViewed: 'unknown',
    };

    // 1. Strict Privacy Mode Check (fail-closed before network)
    const privacyDecision = await this.privacyService.enforcePrivacyPolicy({
      target: 'cloud',
      isRouterEscalated: false,
      payloadDescription: 'Cloud ActionPlan commit',
    });

    if (!privacyDecision.allowed) {
      return {
        outcome: 'request_not_submitted',
        approvalId,
        error: privacyDecision.reason,
        delivery: defaultDelivery,
      };
    }

    // 2. Validate configuration
    const urlCheck = await this.resolveValidatedBaseUrl();
    if (!urlCheck.isValid || !urlCheck.normalizedUrl) {
      return {
        outcome: 'request_not_submitted',
        approvalId,
        error: urlCheck.error ?? 'Cloud backend base URL is not configured.',
        delivery: defaultDelivery,
      };
    }

    const endpoint = `${urlCheck.normalizedUrl}/api/v1/plans/commit`;

    // 3. Build & validate minimal allowlist payload
    const payloadBuild = this.buildCommitPayload(proposal, expectedVersion);
    if (!payloadBuild.isValid || !payloadBuild.payload) {
      return {
        outcome: 'request_not_submitted',
        approvalId,
        error: payloadBuild.error ?? 'Failed to build valid commit payload.',
        delivery: defaultDelivery,
      };
    }

    // 4. Resolve credentials securely
    let apiKey = options.explicitApiKey ?? this.explicitApiKey;
    if (!apiKey) {
      const stored = await SecureCredentialStore.getItem(STORAGE_KEYS.CLOUD_API_KEY);
      apiKey = stored?.value?.trim() ?? undefined;
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };

    if (apiKey) {
      headers['X-API-Key'] = apiKey;
    }

    // 5. Construct HTTP request with timeout
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const fetchImpl = this.customFetch ?? globalThis.fetch;

    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payloadBuild.payload),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      // 6. Handle Server Success (201 Created or 200 OK)
      if (response.status === 200 || response.status === 201) {
        let data: BackendCommitPlanResponse;
        try {
          data = (await response.json()) as BackendCommitPlanResponse;
        } catch {
          return {
            outcome: 'server_error',
            approvalId,
            httpStatus: response.status,
            error: 'Server responded with success status but response body was not valid JSON.',
            delivery: defaultDelivery,
          };
        }

        // Validate backend response contract invariants
        if (
          !data ||
          typeof data.approval_id !== 'string' ||
          typeof data.sessions_created !== 'number' ||
          typeof data.is_idempotent_replay !== 'boolean'
        ) {
          return {
            outcome: 'server_error',
            approvalId,
            httpStatus: response.status,
            error: 'Server response body violated CommitPlanResponse contract invariants.',
            rawResponse: data,
            delivery: defaultDelivery,
          };
        }

        return {
          outcome: 'server_accepted',
          approvalId: data.approval_id,
          httpStatus: response.status,
          sessionsCreated: data.sessions_created,
          isIdempotentReplay: data.is_idempotent_replay,
          rawResponse: data,
          delivery: {
            serverPersisted: true,
            notificationProviderAccepted: false,
            deviceReceived: 'unknown',
            userViewed: 'unknown',
          },
        };
      }

      // 7. Handle Client Rejections (400, 401, 403, 409, 422)
      if (
        response.status === 400 ||
        response.status === 401 ||
        response.status === 403 ||
        response.status === 409 ||
        response.status === 422
      ) {
        let detailMessage = `Request rejected by cloud backend (HTTP ${response.status}).`;
        try {
          const errData = (await response.json()) as Record<string, unknown>;
          if (typeof errData.detail === 'string') {
            detailMessage = errData.detail;
          } else if (Array.isArray(errData.detail)) {
            detailMessage = JSON.stringify(errData.detail);
          }
        } catch {
          // Keep generic detail message
        }

        return {
          outcome: 'request_rejected',
          approvalId,
          httpStatus: response.status,
          error: detailMessage,
          delivery: defaultDelivery,
        };
      }

      // 8. Handle Server Errors (500, 502, 503, 504, etc.)
      let serverErrorMessage = `Cloud backend error (HTTP ${response.status}).`;
      try {
        const errData = (await response.json()) as Record<string, unknown>;
        if (typeof errData.detail === 'string') {
          serverErrorMessage = errData.detail;
        }
      } catch {
        // Keep generic message
      }

      return {
        outcome: 'server_error',
        approvalId,
        httpStatus: response.status,
        error: serverErrorMessage,
        delivery: defaultDelivery,
      };
    } catch (err: unknown) {
      clearTimeout(timeoutId);

      // 9. Handle Network Timeout (Ambiguous outcome)
      if (err instanceof Error && err.name === 'AbortError') {
        return {
          outcome: 'outcome_unknown',
          approvalId,
          isAmbiguous: true,
          error: `Commit request timed out after ${timeoutMs / 1000} seconds. Operation outcome is unknown; server may have received and processed the request. Original approval_id preserved for idempotent retry.`,
          delivery: defaultDelivery,
        };
      }

      // 10. Handle Network Drop / Failure (Ambiguous outcome)
      return {
        outcome: 'outcome_unknown',
        approvalId,
        isAmbiguous: true,
        error:
          'Network connection failed during plan commit. Operation outcome is unknown. Original approval_id preserved for idempotent retry.',
        delivery: defaultDelivery,
      };
    }
  }
}
