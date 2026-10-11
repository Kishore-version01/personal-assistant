// Mocks for React Native and Expo in Node Jest
jest.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (obj: any) => obj.ios || obj.default },
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
}));
jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));
jest.mock('expo-device', () => ({
  isDevice: true,
}));
jest.mock('expo-constants', () => ({
  default: { executionEnvironment: 'bare', expoConfig: { extra: {} } },
  ExecutionEnvironment: { Bare: 'bare', Standalone: 'standalone', StoreClient: 'storeClient' },
}));
jest.mock('expo-secure-store', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(true),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  getItemAsync: jest.fn().mockResolvedValue(null),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
}));
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
}));

import {
  CloudCommitClient,
  DEFAULT_COMMIT_TIMEOUT_MS,
  CloudCommitResult,
} from '../services/cloudCommitClient';
import { ProposalExecutionService } from '../services/proposalExecutionService';
import { ProposalService } from '../services/proposalService';
import { PrivacyPolicyService } from '../services/privacyPolicy';
import {
  ProposalRepository,
  ReminderRepository,
  ConversationRepository,
  LocalProposal,
  ProposedActionItem,
} from '../db';
import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { runMigrations, CURRENT_SCHEMA_VERSION } from '../db/schema';
import { DatabaseManager } from '../db/database';
import { SecureCredentialStore, STORAGE_KEYS, AppConfigStore, CONFIG_KEYS } from '../config/storage';

// Mock SecureCredentialStore and AppConfigStore
jest.mock('../config/storage', () => ({
  SecureCredentialStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    deleteItem: jest.fn(),
  },
  AppConfigStore: {
    getItem: jest.fn(),
    setItem: jest.fn(),
  },
  STORAGE_KEYS: {
    GEMINI_API_KEY: 'pa_gemini_api_key',
    CLOUD_API_KEY: 'pa_cloud_api_key',
    RECIPIENT_PUSH_TOKEN: 'pa_recipient_push_token',
  },
  CONFIG_KEYS: {
    STRICT_PRIVACY_MODE: 'pa_config_strict_privacy_mode',
  },
}));

describe('CloudCommitClient (Phase 4.6 — Cloud Commit REST Client)', () => {
  const mockedSecureStore = jest.mocked(SecureCredentialStore);
  const mockedConfigStore = jest.mocked(AppConfigStore);

  let mockFetch: jest.Mock;
  let privacyService: PrivacyPolicyService;
  let client: CloudCommitClient;
  let inMemoryDb: InMemorySQLiteDatabase;
  let proposalRepo: ProposalRepository;
  let reminderRepo: ReminderRepository;
  let executionService: ProposalExecutionService;
  let proposalService: ProposalService;

  const TEST_BASE_URL = 'http://192.168.1.100:8000';
  const TEST_API_KEY = 'test-cloud-api-key-12345';

  beforeEach(async () => {
    jest.clearAllMocks();
    mockFetch = jest.fn();

    // Default: Strict Privacy Mode is OFF in test cases that specifically exercise transport
    mockedConfigStore.getItem.mockResolvedValue('false');

    // Default: Cloud API key is configured
    mockedSecureStore.getItem.mockResolvedValue({
      success: true,
      value: TEST_API_KEY,
    });

    privacyService = new PrivacyPolicyService();

    client = new CloudCommitClient({
      baseUrl: TEST_BASE_URL,
      apiKey: TEST_API_KEY,
      timeoutMs: 1000,
      customFetch: mockFetch as any,
      privacyService,
    });

    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    await runMigrations(inMemoryDb, CURRENT_SCHEMA_VERSION);
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);

    const convRepo = new ConversationRepository(async () => inMemoryDb);
    await convRepo.create({ id: 'conv-1', title: 'Test Conversation' });

    proposalRepo = new ProposalRepository(async () => inMemoryDb);
    reminderRepo = new ReminderRepository(async () => inMemoryDb);
    proposalService = new ProposalService(proposalRepo);
    executionService = new ProposalExecutionService(proposalRepo, reminderRepo);
  });

  const makeValidCloudProposal = (overrides: Partial<LocalProposal> = {}): LocalProposal => {
    const action: ProposedActionItem = {
      id: 'action-123',
      action_type: 'create_scheduled_session',
      title: 'Study Physics',
      scheduled_at: '2026-10-15T10:00:00.000Z',
      duration_mins: 60,
      delivery_method: 'cloud',
      recipient: 'device-target-abc',
    };

    return {
      id: 'prop-uuid-999',
      conversation_id: 'conv-111',
      message_id: 'msg-222',
      proposal_type: 'schedule',
      title: 'Schedule: Study Physics',
      description: 'Staged study session',
      proposed_actions: JSON.stringify([action]),
      delivery_method: 'cloud',
      feasibility_status: 'feasible',
      warnings: null,
      status: 'approved',
      version: 1,
      created_at: '2026-10-11T08:00:00.000Z',
      updated_at: '2026-10-11T08:00:00.000Z',
      approval_timestamp: '2026-10-11T08:01:00.000Z',
      execution_status: 'none',
      execution_result: null,
      ...overrides,
    };
  };

  // =========================================================================
  // A. Configuration Validation
  // =========================================================================
  describe('A. Configuration Validation', () => {
    it('rejects commit when base URL is missing/empty', async () => {
      const clientNoUrl = new CloudCommitClient({
        baseUrl: '',
        apiKey: TEST_API_KEY,
        customFetch: mockFetch as any,
        privacyService,
      });

      const proposal = makeValidCloudProposal();
      const result = await clientNoUrl.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('base URL is not configured');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects commit when base URL is invalid or malformed', async () => {
      const clientBadUrl = new CloudCommitClient({
        baseUrl: 'not-a-valid-url',
        customFetch: mockFetch as any,
        privacyService,
      });

      const proposal = makeValidCloudProposal();
      const result = await clientBadUrl.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Malformed URL');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects non-http/https protocols (e.g. ftp://)', async () => {
      const clientFtpUrl = new CloudCommitClient({
        baseUrl: 'ftp://api.example.com',
        customFetch: mockFetch as any,
        privacyService,
      });

      const proposal = makeValidCloudProposal();
      const result = await clientFtpUrl.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Invalid protocol');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('proceeds without X-API-Key header if no key is configured on client', async () => {
      mockedSecureStore.getItem.mockResolvedValueOnce({ success: true, value: null });

      const clientNoKey = new CloudCommitClient({
        baseUrl: TEST_BASE_URL,
        apiKey: null,
        customFetch: mockFetch as any,
        privacyService,
      });

      mockFetch.mockResolvedValueOnce({
        status: 201,
        json: async () => ({
          approval_id: 'prop-uuid-999',
          sessions_created: 1,
          is_idempotent_replay: false,
        }),
      });

      const proposal = makeValidCloudProposal();
      const result = await clientNoKey.commitProposal(proposal, 1);

      expect(result.outcome).toBe('server_accepted');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const headers = mockFetch.mock.calls[0][1].headers;
      expect(headers['X-API-Key']).toBeUndefined();
    });
  });

  // =========================================================================
  // B. Request Validation & Privacy Invariants
  // =========================================================================
  describe('B. Request Validation & Strict Allowlist', () => {
    it('constructs strict allowlist payload with ONLY approved schedule fields', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 201,
        json: async () => ({
          approval_id: 'prop-uuid-999',
          sessions_created: 1,
          is_idempotent_replay: false,
        }),
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('server_accepted');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [calledUrl, calledOptions] = mockFetch.mock.calls[0];
      expect(calledUrl).toBe(`${TEST_BASE_URL}/api/v1/plans/commit`);
      expect(calledOptions.method).toBe('POST');
      expect(calledOptions.headers['Content-Type']).toBe('application/json');
      expect(calledOptions.headers['X-API-Key']).toBe(TEST_API_KEY);

      const parsedBody = JSON.parse(calledOptions.body);

      // Verify exact expected keys
      expect(Object.keys(parsedBody).sort()).toEqual([
        'actions',
        'approval_id',
        'delivery_channel',
        'recipient',
      ]);
      expect(parsedBody.approval_id).toBe(proposal.id);
      expect(parsedBody.delivery_channel).toBe('mobile');
      expect(parsedBody.recipient).toBe('device-target-abc');

      expect(parsedBody.actions).toHaveLength(1);
      const action = parsedBody.actions[0];
      expect(Object.keys(action).sort()).toEqual([
        'action_id',
        'action_type',
        'approval_id',
        'duration_mins',
        'end',
        'recipient',
        'start',
        'task_name',
      ]);
      expect(action.action_type).toBe('create_scheduled_session');
      expect(action.task_name).toBe('Study Physics');
      expect(action.duration_mins).toBe(60);

      // CRITICAL PRIVACY CHECKS: Zero conversation, memories, or notes
      expect(parsedBody.conversation_id).toBeUndefined();
      expect(parsedBody.message_id).toBeUndefined();
      expect(parsedBody.messages).toBeUndefined();
      expect(parsedBody.memories).toBeUndefined();
      expect(parsedBody.notes).toBeUndefined();
      expect(parsedBody.reasoning).toBeUndefined();
      expect(parsedBody.thoughts).toBeUndefined();
      expect(parsedBody.user_id).toBeUndefined();
      expect(parsedBody.account_id).toBeUndefined();
    });

    it('strictly blocks transmission when Strict Privacy Mode is active (fail-closed)', async () => {
      mockedConfigStore.getItem.mockResolvedValueOnce('true'); // Strict Privacy Mode ON

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Strict Privacy Mode is active');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects unapproved proposal (pending_approval status)', async () => {
      const proposal = makeValidCloudProposal({ status: 'pending_approval' });
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Explicit human approval is required');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects rejected proposal', async () => {
      const proposal = makeValidCloudProposal({ status: 'rejected' });
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Cannot commit proposal in status');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects invalidated proposal', async () => {
      const proposal = makeValidCloudProposal({ status: 'invalidated' });
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Cannot commit proposal in status');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects stale version when requested version does not match proposal revision', async () => {
      const proposal = makeValidCloudProposal({ version: 2 });
      const result = await client.commitProposal(proposal, 1); // Requested version 1 != 2

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Version conflict');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects local delivery_method (local proposals must not be sent to cloud)', async () => {
      const proposal = makeValidCloudProposal({ delivery_method: 'local' });
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('Cannot submit local proposal to cloud');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects unsupported action_type (e.g. create_reminder)', async () => {
      const reminderAction: ProposedActionItem = {
        id: 'action-rem-1',
        action_type: 'create_reminder',
        title: 'Call Doctor',
        scheduled_at: '2026-10-15T10:00:00.000Z',
        delivery_method: 'cloud',
      };

      const proposal = makeValidCloudProposal({
        proposed_actions: JSON.stringify([reminderAction]),
      });

      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain("unsupported action_type 'create_reminder'");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects action with invalid duration_mins (<= 0)', async () => {
      const badDurationAction: ProposedActionItem = {
        id: 'action-1',
        action_type: 'create_scheduled_session',
        title: 'Study',
        scheduled_at: '2026-10-15T10:00:00.000Z',
        duration_mins: 0,
        delivery_method: 'cloud',
      };

      const proposal = makeValidCloudProposal({
        proposed_actions: JSON.stringify([badDurationAction]),
      });

      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_not_submitted');
      expect(result.error).toContain('positive integer duration_mins');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // C. HTTP Transport & Response Interpretation
  // =========================================================================
  describe('C. HTTP Behavior & Error Handling', () => {
    it('handles HTTP 201 Created (initial commit)', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 201,
        json: async () => ({
          approval_id: 'prop-uuid-999',
          sessions_created: 2,
          is_idempotent_replay: false,
        }),
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('server_accepted');
      expect(result.httpStatus).toBe(201);
      expect(result.sessionsCreated).toBe(2);
      expect(result.isIdempotentReplay).toBe(false);
      expect(result.delivery.serverPersisted).toBe(true);
      expect(result.delivery.notificationProviderAccepted).toBe(false);
      expect(result.delivery.deviceReceived).toBe('unknown');
      expect(result.delivery.userViewed).toBe('unknown');
    });

    it('handles HTTP 200 OK (idempotent replay)', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 200,
        json: async () => ({
          approval_id: 'prop-uuid-999',
          sessions_created: 2,
          is_idempotent_replay: true,
        }),
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('server_accepted');
      expect(result.httpStatus).toBe(200);
      expect(result.sessionsCreated).toBe(2);
      expect(result.isIdempotentReplay).toBe(true);
    });

    it('handles HTTP 401 Unauthorized (missing or bad API key)', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 401,
        json: async () => ({ detail: 'Invalid or missing API key.' }),
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_rejected');
      expect(result.httpStatus).toBe(401);
      expect(result.error).toContain('Invalid or missing API key');
      expect(result.delivery.serverPersisted).toBe(false);
    });

    it('handles HTTP 409 Conflict (idempotency fingerprint mismatch)', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 409,
        json: async () => ({
          detail: 'Approval ID was previously committed with conflicting plan actions.',
        }),
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_rejected');
      expect(result.httpStatus).toBe(409);
      expect(result.error).toContain('conflicting plan actions');
    });

    it('handles HTTP 422 Unprocessable Entity (schema validation failure)', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 422,
        json: async () => ({ detail: 'Field required: actions' }),
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('request_rejected');
      expect(result.httpStatus).toBe(422);
      expect(result.error).toContain('Field required');
    });

    it('handles HTTP 503 Service Unavailable', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 503,
        json: async () => ({ detail: 'Persistence service is temporarily unavailable.' }),
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('server_error');
      expect(result.httpStatus).toBe(503);
      expect(result.error).toContain('Persistence service is temporarily unavailable');
    });

    it('handles malformed JSON in server response body', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 200,
        json: async () => {
          throw new Error('Unexpected token < in JSON');
        },
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('server_error');
      expect(result.error).toContain('not valid JSON');
    });

    it('handles invalid response schema (missing approval_id or sessions_created)', async () => {
      mockFetch.mockResolvedValueOnce({
        status: 200,
        json: async () => ({ status: 'ok' }), // Missing contract fields
      });

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('server_error');
      expect(result.error).toContain('violated CommitPlanResponse contract invariants');
    });
  });

  // =========================================================================
  // D. Idempotency & Ambiguous Outcomes
  // =========================================================================
  describe('D. Idempotency & Ambiguous Outcomes (Timeouts and Drops)', () => {
    it('represents network timeout as outcome_unknown and preserves approval_id', async () => {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      mockFetch.mockRejectedValueOnce(abortError);

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('outcome_unknown');
      expect(result.isAmbiguous).toBe(true);
      expect(result.approvalId).toBe(proposal.id);
      expect(result.error).toContain('timed out');
      expect(result.delivery.serverPersisted).toBe(false);
    });

    it('represents network drop / failure as outcome_unknown without claiming failure', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      const proposal = makeValidCloudProposal();
      const result = await client.commitProposal(proposal, 1);

      expect(result.outcome).toBe('outcome_unknown');
      expect(result.isAmbiguous).toBe(true);
      expect(result.approvalId).toBe(proposal.id);
      expect(result.error).toContain('Network connection failed');
    });

    it('preserves the identical approval_id across retry attempts', async () => {
      // First attempt times out
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      mockFetch.mockRejectedValueOnce(abortError);

      const proposal = makeValidCloudProposal();
      const res1 = await client.commitProposal(proposal, 1);

      expect(res1.outcome).toBe('outcome_unknown');
      expect(res1.approvalId).toBe(proposal.id);

      // Second attempt succeeds via idempotent replay
      mockFetch.mockResolvedValueOnce({
        status: 200,
        json: async () => ({
          approval_id: proposal.id,
          sessions_created: 1,
          is_idempotent_replay: true,
        }),
      });

      const res2 = await client.commitProposal(proposal, 1);

      expect(res2.outcome).toBe('server_accepted');
      expect(res2.approvalId).toBe(proposal.id);
      expect(res2.isIdempotentReplay).toBe(true);

      // Verify that both calls used the exact same URL and body approval_id
      const body1 = JSON.parse(mockFetch.mock.calls[0][1].body);
      const body2 = JSON.parse(mockFetch.mock.calls[1][1].body);
      expect(body1.approval_id).toBe(proposal.id);
      expect(body2.approval_id).toBe(proposal.id);
      expect(body1.approval_id).toBe(body2.approval_id);
    });
  });

  // =========================================================================
  // E. Proposal Execution Service Integration
  // =========================================================================
  describe('E. ProposalExecutionService Integration', () => {
    it('executes approved cloud proposal to executed status on server acceptance', async () => {
      // 1. Stage proposal in DB
      const staged = await proposalService.createScheduleProposal({
        conversationId: 'conv-1',
        title: 'Physics Study',
        description: 'Physics revision sessions',
        sessions: [
          {
            title: 'Session 1',
            scheduledAt: new Date(Date.now() + 3600000),
            durationMins: 45,
            deliveryMethod: 'cloud',
          },
        ],
        deliveryMethod: 'cloud',
      });

      expect(staged.status).toBe('pending_approval');
      expect(staged.delivery_method).toBe('cloud');

      // 2. User approves proposal
      const approved = await proposalRepo.transitionStatus(
        staged.id,
        'pending_approval',
        'approved',
        1
      );
      expect(approved.status).toBe('approved');

      // 3. Mock server acceptance
      mockFetch.mockResolvedValueOnce({
        status: 201,
        json: async () => ({
          approval_id: staged.id,
          sessions_created: 1,
          is_idempotent_replay: false,
        }),
      });

      // 4. Execute commit
      const execResult = await executionService.commitApprovedCloudProposal(staged.id, 1, client);

      expect(execResult.success).toBe(true);
      expect(execResult.proposal.status).toBe('executed');
      expect(execResult.proposal.execution_status).toBe('success');
      expect(execResult.message).toContain('1 sessions created');

      const parsedResult = JSON.parse(execResult.proposal.execution_result!);
      expect(parsedResult.outcome).toBe('server_accepted');
      expect(parsedResult.delivery.serverPersisted).toBe(true);
      expect(parsedResult.delivery.notificationProviderAccepted).toBe(false);
    });

    it('handles ambiguous timeout in execution service by keeping pending status and original ID', async () => {
      const staged = await proposalService.createScheduleProposal({
        conversationId: 'conv-1',
        title: 'Math Study',
        description: 'Math revision',
        sessions: [
          {
            title: 'Session 1',
            scheduledAt: new Date(Date.now() + 3600000),
            durationMins: 30,
            deliveryMethod: 'cloud',
          },
        ],
        deliveryMethod: 'cloud',
      });

      await proposalRepo.transitionStatus(staged.id, 'pending_approval', 'approved', 1);

      // Mock timeout
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      mockFetch.mockRejectedValueOnce(abortError);

      const execResult = await executionService.commitApprovedCloudProposal(staged.id, 1, client);

      expect(execResult.success).toBe(false);
      expect(execResult.isPartialFailure).toBe(true);
      expect(execResult.proposal.execution_status).toBe('pending');

      const parsedResult = JSON.parse(execResult.proposal.execution_result!);
      expect(parsedResult.outcome).toBe('unknown');
      expect(parsedResult.is_ambiguous).toBe(true);
      expect(parsedResult.approval_id).toBe(staged.id);
    });

    it('rejects committing an unapproved proposal via execution service', async () => {
      const staged = await proposalService.createScheduleProposal({
        conversationId: 'conv-1',
        title: 'Chemistry',
        description: 'Chem revision',
        sessions: [
          {
            title: 'Session 1',
            scheduledAt: new Date(Date.now() + 3600000),
            durationMins: 60,
            deliveryMethod: 'cloud',
          },
        ],
        deliveryMethod: 'cloud',
      });

      // Still in pending_approval
      await expect(
        executionService.commitApprovedCloudProposal(staged.id, 1, client)
      ).rejects.toThrow("Cannot commit proposal in state 'pending_approval'");

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects committing when editing has invalidated the approved version', async () => {
      const staged = await proposalService.createScheduleProposal({
        conversationId: 'conv-1',
        title: 'Biology',
        description: 'Bio revision',
        sessions: [
          {
            title: 'Session 1',
            scheduledAt: new Date(Date.now() + 3600000),
            durationMins: 60,
            deliveryMethod: 'cloud',
          },
        ],
        deliveryMethod: 'cloud',
      });

      await proposalRepo.transitionStatus(staged.id, 'pending_approval', 'approved', 1);

      // User edits title -> increments version to 2, resets status to pending_approval
      const edited = await proposalService.editProposal(staged.id, 1, {
        title: 'Biology (Advanced)',
      });

      expect(edited.version).toBe(2);
      expect(edited.status).toBe('pending_approval');

      // Attempting to submit stale version 1 fails
      await expect(
        executionService.commitApprovedCloudProposal(staged.id, 1, client)
      ).rejects.toThrow('Version conflict');

      // Attempting to submit version 2 without fresh approval fails
      await expect(
        executionService.commitApprovedCloudProposal(staged.id, 2, client)
      ).rejects.toThrow("Cannot commit proposal in state 'pending_approval'");

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('prevents local proposals from entering cloud commit path', async () => {
      const localProp = await proposalService.createReminderProposal({
        conversationId: 'conv-1',
        title: 'Local Doctor Appointment',
        scheduledAt: new Date(Date.now() + 3600000),
        deliveryMethod: 'local',
      });

      await proposalRepo.transitionStatus(localProp.id, 'pending_approval', 'approved', 1);

      await expect(
        executionService.commitApprovedCloudProposal(localProp.id, 1, client)
      ).rejects.toThrow("Cannot submit proposal with delivery_method 'local'");

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
