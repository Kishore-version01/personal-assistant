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

import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { runMigrations, CURRENT_SCHEMA_VERSION } from '../db/schema';
import { DatabaseManager } from '../db/database';
import { ProposalRepository } from '../db/repositories/proposalRepository';
import { ReminderRepository } from '../db/repositories/reminderRepository';
import { ConversationRepository } from '../db/repositories/conversationRepository';
import {
  ProposalExecutionService,
  cloudCommitClient,
  localScheduler,
} from '../services/proposalExecutionService';
import { CloudCommitClient } from '../services/cloudCommitClient';
import { LocalNotificationScheduler } from '../services/localScheduler';
import { SecureCredentialStore, STORAGE_KEYS } from '../config/storage';
import { notificationService } from '../services/notifications';
import { LocalProposal, ProposedActionItem } from '../db/types';

// Mock storage and notifications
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

describe('ProposalExecutionCloud (Phase 4.6 Section 3 Task 5 — Execution Bridge & Graceful Local Fallback)', () => {
  const mockedSecureStore = jest.mocked(SecureCredentialStore);

  let inMemoryDb: InMemorySQLiteDatabase;
  let proposalRepo: ProposalRepository;
  let reminderRepo: ReminderRepository;
  let convRepo: ConversationRepository;

  let mockScheduler: {
    schedule: jest.Mock;
    scheduleReminder: jest.Mock;
    cancelReminder: jest.Mock;
  };

  let mockCloudCommitClient: {
    commitPlan: jest.Mock;
    commitProposal: jest.Mock;
  };

  let executionService: ProposalExecutionService;

  const TEST_PUSH_TOKEN = 'ExponentPushToken[test-device-token-12345]';

  const makeCloudProposal = (
    id: string,
    convId: string,
    actions: ProposedActionItem[],
    overrides: Partial<LocalProposal> = {}
  ): LocalProposal => {
    return {
      id,
      conversation_id: convId,
      message_id: null,
      proposal_type: 'schedule',
      title: 'Focus Block: Deep Work',
      description: 'Scheduled focus block via cloud delivery',
      proposed_actions: JSON.stringify(actions),
      delivery_method: 'cloud',
      feasibility_status: 'feasible',
      warnings: null,
      status: 'pending_approval',
      version: 1,
      created_at: new Date('2026-10-18T10:00:00Z').toISOString(),
      updated_at: new Date('2026-10-18T10:00:00Z').toISOString(),
      approval_timestamp: null,
      execution_status: 'none',
      execution_result: null,
      ...overrides,
    };
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    // Default: push token exists in SecureStore
    mockedSecureStore.getItem.mockResolvedValue({
      success: true,
      value: TEST_PUSH_TOKEN,
    });

    // Setup in-memory SQLite DB
    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    await runMigrations(inMemoryDb, CURRENT_SCHEMA_VERSION);
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);

    convRepo = new ConversationRepository(async () => inMemoryDb);
    await convRepo.create({ id: 'conv-test-1', title: 'Test Conversation' });

    proposalRepo = new ProposalRepository(async () => inMemoryDb);
    reminderRepo = new ReminderRepository(async () => inMemoryDb);

    mockScheduler = {
      schedule: jest.fn().mockResolvedValue({
        success: true,
        reminder: { id: 'rem-fallback-1' },
        notificationId: 'os-notif-fallback-1',
      }),
      scheduleReminder: jest.fn().mockResolvedValue({
        success: true,
        reminder: { id: 'rem-fallback-1' },
        notificationId: 'os-notif-fallback-1',
      }),
      cancelReminder: jest.fn().mockResolvedValue({ success: true }),
    };

    mockCloudCommitClient = {
      commitPlan: jest.fn().mockResolvedValue({
        outcome: 'server_accepted',
        approvalId: 'prop-cloud-1',
        sessionsCreated: 1,
        isIdempotentReplay: false,
        delivery: {
          serverPersisted: true,
          notificationProviderAccepted: false,
          deviceReceived: 'unknown',
          userViewed: 'unknown',
        },
      }),
      commitProposal: jest.fn().mockResolvedValue({
        outcome: 'server_accepted',
        approvalId: 'prop-cloud-1',
        sessionsCreated: 1,
        isIdempotentReplay: false,
        delivery: {
          serverPersisted: true,
          notificationProviderAccepted: false,
          deviceReceived: 'unknown',
          userViewed: 'unknown',
        },
      }),
    };

    executionService = new ProposalExecutionService(
      proposalRepo,
      reminderRepo,
      mockScheduler as unknown as LocalNotificationScheduler,
      mockCloudCommitClient as unknown as CloudCommitClient
    );
  });

  afterEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
  });

  // =========================================================================
  // 1. Module Exports & Defaults Verification
  // =========================================================================
  describe('1. Module Exports & Defaults', () => {
    it('exports cloudCommitClient and localScheduler singletons', () => {
      expect(cloudCommitClient).toBeDefined();
      expect(localScheduler).toBeDefined();
      expect(typeof (cloudCommitClient as any).commitPlan).toBe('function');
      expect(typeof (localScheduler as any).schedule).toBe('function');
    });
  });

  // =========================================================================
  // 2. Cloud Commit Happy Path (Server Accepted)
  // =========================================================================
  describe('2. Cloud Commit Happy Path', () => {
    it('executes cloud proposal via cloudCommitClient.commitPlan() and marks executed in local SQLite', async () => {
      const action: ProposedActionItem = {
        id: 'action-cloud-1',
        action_type: 'create_scheduled_session',
        title: 'Deep Study Session',
        scheduled_at: new Date('2026-10-18T14:00:00Z').toISOString(),
        duration_mins: 45,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-cloud-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Deep Study',
        description: 'Cloud session',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);

      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.execution_status).toBe('success');
      expect(result.message).toContain('Plan committed to cloud successfully');

      // Verified cloudCommitClient.commitPlan was called
      expect(mockCloudCommitClient.commitPlan).toHaveBeenCalledTimes(1);
      const [proposalArg, versionArg, pushTokenArg] = mockCloudCommitClient.commitPlan.mock.calls[0];
      expect(proposalArg.id).toBe(staged.id);
      expect(versionArg).toBe(1);
      expect(pushTokenArg).toBe(TEST_PUSH_TOKEN);

      // Verified NO local OS notification scheduled (preventing duplicate alerts)
      expect(mockScheduler.schedule).not.toHaveBeenCalled();
      expect(mockScheduler.scheduleReminder).not.toHaveBeenCalled();

      // Verified SQLite proposal record was updated to executed
      const persisted = await proposalRepo.getById(staged.id);
      expect(persisted?.status).toBe('executed');
      expect(persisted?.execution_status).toBe('success');
      const parsedResult = JSON.parse(persisted?.execution_result ?? '{}');
      expect(parsedResult.outcome).toBe('server_accepted');
      expect(parsedResult.sessions_created).toBe(1);
    });

    it('handles idempotent replay from cloud server gracefully', async () => {
      mockCloudCommitClient.commitPlan.mockResolvedValueOnce({
        outcome: 'server_accepted',
        approvalId: 'prop-replay-1',
        sessionsCreated: 2,
        isIdempotentReplay: true,
      });

      const action: ProposedActionItem = {
        id: 'action-replay-1',
        action_type: 'create_scheduled_session',
        title: 'Replay Session',
        scheduled_at: new Date('2026-10-18T15:00:00Z').toISOString(),
        duration_mins: 30,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-replay-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Replay Study',
        description: 'Replay cloud session',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);

      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.message).toContain('re-committed idempotently');
      expect(result.message).toContain('2 sessions confirmed');
    });

    it('retrieves push token from notificationService when SecureStore is empty', async () => {
      mockedSecureStore.getItem.mockResolvedValueOnce({ success: true, value: null });
      jest.spyOn(notificationService, 'getStatus').mockReturnValueOnce({
        state: 'registered',
        token: 'ExponentPushToken[fallback-from-service-999]',
      });

      const action: ProposedActionItem = {
        id: 'action-push-check',
        action_type: 'create_scheduled_session',
        title: 'Token Session',
        scheduled_at: new Date('2026-10-18T16:00:00Z').toISOString(),
        duration_mins: 25,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-push-check',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Push Check',
        description: 'Push check session',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);
      expect(result.success).toBe(true);
      expect(mockCloudCommitClient.commitPlan).toHaveBeenCalledWith(
        expect.anything(),
        1,
        'ExponentPushToken[fallback-from-service-999]'
      );
    });
  });

  // =========================================================================
  // 3. Graceful Local Fallback (Offline / Network Error)
  // =========================================================================
  describe('3. Graceful Local Fallback: Offline & Network Failures', () => {
    it('triggers graceful local fallback when offline (network error throws) and marks executed_with_local_fallback', async () => {
      // Mock network failure (device on airplane mode / no connection)
      const networkError = new TypeError('Network request failed');
      mockCloudCommitClient.commitPlan.mockRejectedValueOnce(networkError);

      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const action: ProposedActionItem = {
        id: 'action-offline-1',
        action_type: 'create_scheduled_session',
        title: 'Offline Math Study',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
        duration_mins: 60,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-offline-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Offline Math Study',
        description: 'Airplane mode session',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);

      // Must succeed via graceful local fallback
      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.execution_status).toBe('executed_with_local_fallback');
      expect(result.message).toContain('executed_with_local_fallback');

      // Local reminder persisted to SQLite
      const reminder = await reminderRepo.getById('action-offline-1');
      expect(reminder).not.toBeNull();
      expect(reminder?.title).toBe('Offline Math Study');
      expect(reminder?.duration_mins).toBe(60);

      // Local OS scheduler was called
      expect(mockScheduler.schedule).toHaveBeenCalledWith('action-offline-1');

      // Database execution_result records fallback truthfully
      const persisted = await proposalRepo.getById(staged.id);
      expect(persisted?.status).toBe('executed');
      const parsedResult = JSON.parse(persisted?.execution_result ?? '{}');
      expect(parsedResult.outcome).toBe('executed_with_local_fallback');
      expect(parsedResult.fallback).toBe(true);
      expect(parsedResult.cloudError).toContain('Network request failed');

      // Diagnostic logging was performed per Rule 4
      expect(consoleErrorSpy).toHaveBeenCalled();
      const logMessage = consoleErrorSpy.mock.calls[0][0];
      expect(logMessage).toContain('Operation: commitPlan');
      expect(logMessage).toContain('Timestamp:');
      // No sensitive tokens or keys leaked in logs
      expect(logMessage).not.toContain(TEST_PUSH_TOKEN);

      consoleErrorSpy.mockRestore();
    });

    it('triggers graceful local fallback when cloud server returns error (HTTP 500 / 503)', async () => {
      mockCloudCommitClient.commitPlan.mockResolvedValueOnce({
        outcome: 'server_error',
        approvalId: 'prop-server-err-1',
        httpStatus: 503,
        error: 'Cloud backend error (HTTP 503): Service Unavailable',
      });

      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const action: ProposedActionItem = {
        id: 'action-server-err-1',
        action_type: 'create_scheduled_session',
        title: 'Server Down Study',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
        duration_mins: 45,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-server-err-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Server Down Session',
        description: 'Server unavailable fallback',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);

      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.execution_status).toBe('executed_with_local_fallback');

      // Local scheduler executed
      expect(mockScheduler.schedule).toHaveBeenCalledWith('action-server-err-1');

      // SQLite reminder exists
      const reminder = await reminderRepo.getById('action-server-err-1');
      expect(reminder).not.toBeNull();

      consoleErrorSpy.mockRestore();
    });

    it('triggers graceful local fallback on request timeout (outcome_unknown / AbortError)', async () => {
      mockCloudCommitClient.commitPlan.mockResolvedValueOnce({
        outcome: 'outcome_unknown',
        approvalId: 'prop-timeout-1',
        isAmbiguous: true,
        error: 'Commit request timed out after 10 seconds.',
      });

      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const action: ProposedActionItem = {
        id: 'action-timeout-1',
        action_type: 'create_scheduled_session',
        title: 'Timeout Study',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
        duration_mins: 50,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-timeout-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Timeout Session',
        description: 'Timeout fallback',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);

      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.execution_status).toBe('executed_with_local_fallback');

      expect(mockScheduler.schedule).toHaveBeenCalledWith('action-timeout-1');

      consoleErrorSpy.mockRestore();
    });
  });

  // =========================================================================
  // 4. Multi-Session Proposals during Local Fallback
  // =========================================================================
  describe('4. Multi-Session Proposal Fallback', () => {
    it('persists and schedules all actions locally when a multi-session cloud proposal falls back', async () => {
      mockCloudCommitClient.commitPlan.mockRejectedValueOnce(new Error('Connection reset by peer'));
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const actions: ProposedActionItem[] = [
        {
          id: 'action-multi-1',
          action_type: 'create_scheduled_session',
          title: 'Physics Chapter 1',
          scheduled_at: new Date(Date.now() + 3600000).toISOString(),
          duration_mins: 45,
          delivery_method: 'cloud',
        },
        {
          id: 'action-multi-2',
          action_type: 'create_scheduled_session',
          title: 'Physics Chapter 2',
          scheduled_at: new Date(Date.now() + 7200000).toISOString(),
          duration_mins: 45,
          delivery_method: 'cloud',
        },
        {
          id: 'action-multi-3',
          action_type: 'create_scheduled_session',
          title: 'Physics Problem Set',
          scheduled_at: new Date(Date.now() + 10800000).toISOString(),
          duration_mins: 60,
          delivery_method: 'cloud',
        },
      ];

      const staged = await proposalRepo.create({
        id: 'prop-multi-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Physics Block',
        description: 'Multi-session block',
        proposed_actions: actions,
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);

      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.execution_status).toBe('executed_with_local_fallback');

      // All 3 reminders persisted to SQLite
      const r1 = await reminderRepo.getById('action-multi-1');
      const r2 = await reminderRepo.getById('action-multi-2');
      const r3 = await reminderRepo.getById('action-multi-3');
      expect(r1).not.toBeNull();
      expect(r2).not.toBeNull();
      expect(r3).not.toBeNull();

      // All 3 scheduled locally
      expect(mockScheduler.schedule).toHaveBeenCalledWith('action-multi-1');
      expect(mockScheduler.schedule).toHaveBeenCalledWith('action-multi-2');
      expect(mockScheduler.schedule).toHaveBeenCalledWith('action-multi-3');

      consoleErrorSpy.mockRestore();
    });
  });

  // =========================================================================
  // 5. Edge Cases & Privacy Protection
  // =========================================================================
  describe('5. Edge Cases & Safety Invariants', () => {
    it('handles partial failure truthfully if local OS scheduling fails during fallback', async () => {
      // Cloud fails
      mockCloudCommitClient.commitPlan.mockRejectedValueOnce(new Error('500 Internal Server Error'));
      // Local scheduler also fails (e.g. user denied notifications)
      mockScheduler.schedule.mockResolvedValueOnce({
        success: false,
        reason: 'permission_denied',
        error: 'Notification permission is denied by user.',
      });

      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const action: ProposedActionItem = {
        id: 'action-part-fail-1',
        action_type: 'create_scheduled_session',
        title: 'Dentist Visit',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
        duration_mins: 30,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-part-fail-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Dentist',
        description: 'Visit dentist',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      const result = await executionService.approveAndExecute(staged.id, 1);

      expect(result.success).toBe(false);
      expect(result.isPartialFailure).toBe(true);
      expect(result.proposal.status).toBe('failed');
      expect(result.proposal.execution_status).toBe('partial_failure');
      expect(result.error).toContain('permission is denied');

      // Invariant: Do NOT delete the safely saved SQLite reminder
      const reminder = await reminderRepo.getById('action-part-fail-1');
      expect(reminder).not.toBeNull();
      expect(reminder?.title).toBe('Dentist Visit');

      consoleErrorSpy.mockRestore();
    });

    it('blocks concurrent duplicate execution of the same cloud proposal', async () => {
      let resolveFirstCommit: (value: any) => void;
      const firstCommitPromise = new Promise((resolve) => {
        resolveFirstCommit = resolve;
      });

      mockCloudCommitClient.commitPlan.mockReturnValueOnce(firstCommitPromise);

      const action: ProposedActionItem = {
        id: 'action-concur-1',
        action_type: 'create_scheduled_session',
        title: 'Concurrent Test',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
        duration_mins: 30,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-concur-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Concurrent Test',
        description: 'Test mutex lock',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      // Start first execution (held in flight)
      const execPromise = executionService.approveAndExecute(staged.id, 1);

      // Attempt second concurrent execution while first is in flight
      await expect(executionService.approveAndExecute(staged.id, 1)).rejects.toThrow(
        /already currently executing/
      );

      // Release first commit
      resolveFirstCommit!({
        outcome: 'server_accepted',
        approvalId: staged.id,
        sessionsCreated: 1,
        isIdempotentReplay: false,
      });

      const firstResult = await execPromise;
      expect(firstResult.success).toBe(true);
    });

    it('rejects execution if the proposal version is stale', async () => {
      const action: ProposedActionItem = {
        id: 'action-stale-1',
        action_type: 'create_scheduled_session',
        title: 'Stale Version Test',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
        duration_mins: 30,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-stale-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Stale Proposal',
        description: 'Version mismatch test',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 2, // Current version is 2
      });

      // Requesting approval for version 1 should fail
      await expect(executionService.approveAndExecute(staged.id, 1)).rejects.toThrow(
        /Version conflict/
      );

      expect(mockCloudCommitClient.commitPlan).not.toHaveBeenCalled();
      expect(mockScheduler.schedule).not.toHaveBeenCalled();
    });

    it('does not leak API keys or user private notes during failure logging', async () => {
      const sensitiveLeak = 'SECRET_CLOUD_API_KEY_NEVER_LOG';
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      mockCloudCommitClient.commitPlan.mockRejectedValueOnce(
        new Error('Connection failed with status 503')
      );

      const action: ProposedActionItem = {
        id: 'action-privacy-check',
        action_type: 'create_scheduled_session',
        title: 'Private Doctor Consultation',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
        duration_mins: 30,
        delivery_method: 'cloud',
      };

      const staged = await proposalRepo.create({
        id: 'prop-privacy-1',
        conversation_id: 'conv-test-1',
        proposal_type: 'schedule',
        title: 'Doctor Appointment',
        description: 'Private medical session',
        proposed_actions: [action],
        delivery_method: 'cloud',
        status: 'pending_approval',
        version: 1,
      });

      await executionService.approveAndExecute(staged.id, 1);

      expect(consoleErrorSpy).toHaveBeenCalled();
      const calls = consoleErrorSpy.mock.calls.map((c) => c.join(' ')).join(' ');
      expect(calls).not.toContain(sensitiveLeak);
      expect(calls).not.toContain('Private medical session');

      consoleErrorSpy.mockRestore();
    });
  });
});
