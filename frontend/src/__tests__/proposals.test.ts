// Mocks for React Native and Expo in Node Jest
jest.mock('react-native', () => {
  const React = require('react');
  const createMockComponent = (name: string) => {
    return React.forwardRef((allProps: any, ref: any) => {
      const {
        accessibilityRole,
        accessibilityState,
        testID,
        style,
        onPress,
        disabled,
        editable,
        placeholder,
        placeholderTextColor,
        onChangeText,
        value,
        children,
        ...rest
      } = allProps;
      return React.createElement(
        name.toLowerCase(),
        {
          'data-testid': testID,
          'data-role': accessibilityRole,
          ref,
          ...rest,
        },
        children
      );
    });
  };
  return {
    Platform: { OS: 'ios', select: (obj: any) => obj.ios || obj.default },
    AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
    StyleSheet: { create: (styles: any) => styles },
    View: createMockComponent('View'),
    Text: createMockComponent('Text'),
    TouchableOpacity: createMockComponent('TouchableOpacity'),
    TextInput: createMockComponent('TextInput'),
    ActivityIndicator: createMockComponent('ActivityIndicator'),
  };
});
jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));
jest.mock('expo-device', () => ({
  isDevice: true,
}));
jest.mock('expo-constants', () => ({
  default: { executionEnvironment: 'bare' },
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

import React from 'react';
// @ts-ignore
import { renderToStaticMarkup } from 'react-dom/server';
import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { runMigrations, CURRENT_SCHEMA_VERSION } from '../db/schema';
import { DatabaseManager } from '../db/database';
import { ProposalRepository } from '../db/repositories/proposalRepository';
import { ConversationRepository } from '../db/repositories/conversationRepository';
import { MessageRepository } from '../db/repositories/messageRepository';
import { ReminderRepository } from '../db/repositories/reminderRepository';
import { ProposalService } from '../services/proposalService';
import { ProposalExecutionService } from '../services/proposalExecutionService';
import { ChatPipelineService } from '../services/chatPipeline';
import { LocalNotificationScheduler } from '../services/localScheduler';
import { ProposalCard } from '../components/ProposalCard';
import { LocalProposal } from '../db/types';

describe('Phase 4.5 — Proposal Cards & Human Approval Gate', () => {
  let db: InMemorySQLiteDatabase;
  let convRepo: ConversationRepository;
  let reminderRepo: ReminderRepository;
  let proposalRepo: ProposalRepository;
  let proposalService: ProposalService;
  let proposalExecutionService: ProposalExecutionService;
  let mockScheduler: any;

  const fixedNow = new Date('2026-10-10T14:00:00Z');

  beforeEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
    db = new InMemorySQLiteDatabase();
    await runMigrations(db);
    DatabaseManager.getInstance().setCustomProvider(async () => db);

    convRepo = new ConversationRepository(async () => db);
    reminderRepo = new ReminderRepository(async () => db);
    proposalRepo = new ProposalRepository(async () => db);

    proposalService = new ProposalService(proposalRepo);

    mockScheduler = {
      scheduleReminder: jest.fn().mockResolvedValue({
        success: true,
        reminder: { id: 'rem-1' },
        notificationId: 'os-notif-999',
      }),
      cancelReminder: jest.fn().mockResolvedValue({ success: true }),
    };

    proposalExecutionService = new ProposalExecutionService(
      proposalRepo,
      reminderRepo,
      mockScheduler as unknown as LocalNotificationScheduler
    );
  });

  afterEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
  });

  describe('A. Proposal Lifecycle & Persistence', () => {
    it('creates and persists a proposal defaulting to cloud in pending_approval state', async () => {
      const conv = await convRepo.create({ title: 'Lifecycle Conv' });
      const scheduledTime = new Date('2026-10-10T18:00:00Z');

      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Study Calculus',
        scheduledAt: scheduledTime,
        referenceTime: fixedNow,
      });

      expect(proposal.id).toBeDefined();
      expect(proposal.conversation_id).toBe(conv.id);
      expect(proposal.proposal_type).toBe('reminder');
      expect(proposal.title).toBe('Reminder: Study Calculus');
      expect(proposal.status).toBe('pending_approval');
      expect(proposal.version).toBe(1);
      expect(proposal.delivery_method).toBe('cloud');
      expect(proposal.feasibility_status).toBe('feasible');
      expect(proposal.approval_timestamp).toBeNull();
      expect(proposal.execution_status).toBe('none');

      const actions = JSON.parse(proposal.proposed_actions);
      expect(actions.length).toBe(1);
      expect(actions[0].delivery_method).toBe('cloud');

      // CORE PRINCIPLE: Generating a proposal does NOT execute it
      const activeReminders = await reminderRepo.getActiveReminders();
      expect(activeReminders.length).toBe(0);
      expect(mockScheduler.scheduleReminder).not.toHaveBeenCalled();

      // Verify persistence in SQLite
      const fetched = await proposalRepo.getById(proposal.id);
      expect(fetched).not.toBeNull();
      expect(fetched?.id).toBe(proposal.id);
      expect(fetched?.status).toBe('pending_approval');
      expect(fetched?.delivery_method).toBe('cloud');
    });

    it('allows manually creating a reminder proposal with local delivery_method', async () => {
      const conv = await convRepo.create({ title: 'Manual Local Conv' });
      const scheduledTime = new Date('2026-10-10T18:00:00Z');

      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Offline Study',
        scheduledAt: scheduledTime,
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      expect(proposal.delivery_method).toBe('local');
      const actions = JSON.parse(proposal.proposed_actions);
      expect(actions[0].delivery_method).toBe('local');
    });

    it('survives database restart and retains pending proposals with valid state', async () => {
      const conv = await convRepo.create({ title: 'Restart Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Review PRs',
        scheduledAt: new Date('2026-10-10T20:00:00Z'),
        referenceTime: fixedNow,
      });

      // Simulate app restart / reopen
      const reopenedDb = db.cloneForReopen();
      const reopenedRepo = new ProposalRepository(async () => reopenedDb);

      const restored = await reopenedRepo.getById(proposal.id);
      expect(restored).not.toBeNull();
      expect(restored?.status).toBe('pending_approval');
      expect(restored?.version).toBe(1);
      expect(restored?.delivery_method).toBe('cloud');
      expect(restored?.title).toBe('Reminder: Review PRs');
    });

    it('creates a multi-session schedule proposal defaulting to cloud and validates constraints', async () => {
      const conv = await convRepo.create({ title: 'Schedule Conv' });

      const schedule = await proposalService.createScheduleProposal({
        conversationId: conv.id,
        title: 'Math Marathon',
        description: 'Two study blocks for final exam prep',
        sessions: [
          {
            title: 'Session 1: Algebra',
            scheduledAt: new Date('2026-10-10T15:00:00Z'),
            durationMins: 60,
          },
          {
            title: 'Session 2: Calculus',
            scheduledAt: new Date('2026-10-10T17:00:00Z'),
            durationMins: 60,
          },
        ],
        referenceTime: fixedNow,
      });

      expect(schedule.proposal_type).toBe('schedule');
      expect(schedule.status).toBe('pending_approval');
      expect(schedule.delivery_method).toBe('cloud');
      const actions = JSON.parse(schedule.proposed_actions);
      expect(actions.length).toBe(2);
      expect(actions[0].title).toBe('Session 1: Algebra');
      expect(actions[0].delivery_method).toBe('cloud');
      expect(actions[1].title).toBe('Session 2: Calculus');
      expect(actions[1].delivery_method).toBe('cloud');
    });

    it('creates a schedule proposal with explicit local deliveryMethod and per-session overrides', async () => {
      const conv = await convRepo.create({ title: 'Schedule Local Conv' });

      const schedule = await proposalService.createScheduleProposal({
        conversationId: conv.id,
        title: 'Mixed Plan',
        description: 'Mixed delivery sessions',
        deliveryMethod: 'local',
        sessions: [
          {
            title: 'Session 1: Inherited Local',
            scheduledAt: new Date('2026-10-10T15:00:00Z'),
            durationMins: 45,
          },
          {
            title: 'Session 2: Explicit Cloud Override',
            scheduledAt: new Date('2026-10-10T17:00:00Z'),
            durationMins: 45,
            deliveryMethod: 'cloud',
          },
        ],
        referenceTime: fixedNow,
      });

      expect(schedule.delivery_method).toBe('local');
      const actions = JSON.parse(schedule.proposed_actions);
      expect(actions[0].delivery_method).toBe('local');
      expect(actions[1].delivery_method).toBe('cloud');
    });

    it('allows editing proposal to toggle deliveryMethod between cloud and local', async () => {
      const conv = await convRepo.create({ title: 'Toggle Delivery Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Default Cloud Proposal',
        scheduledAt: new Date('2026-10-10T18:00:00Z'),
        referenceTime: fixedNow,
      });

      expect(proposal.delivery_method).toBe('cloud');

      // Edit to local
      const editedToLocal = await proposalService.editProposal(
        proposal.id,
        1,
        { deliveryMethod: 'local' },
        fixedNow
      );
      expect(editedToLocal.delivery_method).toBe('local');
      const localActions = JSON.parse(editedToLocal.proposed_actions);
      expect(localActions[0].delivery_method).toBe('local');

      // Edit back to cloud
      const editedToCloud = await proposalService.editProposal(
        proposal.id,
        2,
        { deliveryMethod: 'cloud' },
        fixedNow
      );
      expect(editedToCloud.delivery_method).toBe('cloud');
      const cloudActions = JSON.parse(editedToCloud.proposed_actions);
      expect(cloudActions[0].delivery_method).toBe('cloud');
    });
  });

  describe('B. Human Approval Security & Invariants', () => {
    it('enforces that a proposal CANNOT execute without explicit human approval', async () => {
      const conv = await convRepo.create({ title: 'Security Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Call Doctor',
        scheduledAt: new Date('2026-10-10T16:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      // No execution before approval
      const activeRemindersBefore = await reminderRepo.getActiveReminders();
      expect(activeRemindersBefore.length).toBe(0);

      // Explicit human approval action executed
      const result = await proposalExecutionService.approveAndExecute(proposal.id, proposal.version);
      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');

      // Now reminder is created in SQLite
      const activeRemindersAfter = await reminderRepo.getActiveReminders();
      expect(activeRemindersAfter.length).toBe(1);
      expect(activeRemindersAfter[0].title).toBe('Call Doctor');
    });

    it('rejects execution if a proposal has been rejected by the user', async () => {
      const conv = await convRepo.create({ title: 'Reject Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Unwanted Reminder',
        scheduledAt: new Date('2026-10-10T19:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      // User clicks [Reject]
      const rejected = await proposalService.rejectProposal(proposal.id, proposal.version);
      expect(rejected.status).toBe('rejected');

      // Attempting to approve or execute a rejected proposal fails
      await expect(
        proposalExecutionService.approveAndExecute(proposal.id, proposal.version)
      ).rejects.toThrow(/Cannot approve proposal in state 'rejected'/i);

      // No reminders created
      const reminders = await reminderRepo.getActiveReminders();
      expect(reminders.length).toBe(0);
    });

    it('rejects execution if a proposal has been invalidated', async () => {
      const conv = await convRepo.create({ title: 'Invalidate Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Outdated Action',
        scheduledAt: new Date('2026-10-10T19:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      await proposalService.invalidateProposal(proposal.id);

      await expect(
        proposalExecutionService.approveAndExecute(proposal.id, proposal.version)
      ).rejects.toThrow(/Cannot approve proposal in state 'invalidated'/i);
    });

    it('blocks execution when an approval request contains a stale version identifier', async () => {
      const conv = await convRepo.create({ title: 'Version Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Original Title',
        scheduledAt: new Date('2026-10-10T18:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      // Edit proposal: bumps version 1 -> 2
      const edited = await proposalService.editProposal(
        proposal.id,
        1,
        { title: 'Revised Title' },
        fixedNow
      );
      expect(edited.version).toBe(2);

      // Attempting to approve with stale version 1 must throw
      await expect(
        proposalExecutionService.approveAndExecute(proposal.id, 1)
      ).rejects.toThrow(/Version conflict: Proposal is at revision 2, but approval was requested for revision 1/i);
    });

    it('invalidates prior approval when a proposal is edited, requiring fresh approval', async () => {
      const conv = await convRepo.create({ title: 'Edit Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'First Draft',
        scheduledAt: new Date('2026-10-10T17:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      // Transition to approved (e.g. user approved v1)
      await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1, {
        approval_timestamp: new Date().toISOString(),
      });

      // User edits the approved proposal: changes title and time
      const edited = await proposalService.editProposal(
        proposal.id,
        1,
        {
          title: 'Second Draft',
          scheduledAt: '2026-10-10T21:00:00Z',
        },
        fixedNow
      );

      // Prior approval is strictly revoked
      expect(edited.version).toBe(2);
      expect(edited.status).toBe('pending_approval');
      expect(edited.approval_timestamp).toBeNull();

      // Fresh approval for v2 succeeds
      const result = await proposalExecutionService.approveAndExecute(proposal.id, 2);
      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.version).toBe(2);
    });

    it('prevents double-execution on repeated approval taps or retries', async () => {
      const conv = await convRepo.create({ title: 'Double Tap Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Single Reminder',
        scheduledAt: new Date('2026-10-10T19:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      // First approval tap
      const res1 = await proposalExecutionService.approveAndExecute(proposal.id, 1);
      expect(res1.success).toBe(true);

      // Second approval tap (rapid button press)
      await expect(
        proposalExecutionService.approveAndExecute(proposal.id, 1)
      ).rejects.toThrow(/Cannot approve proposal in state 'executed'/i);

      // Exactly 1 reminder exists, notification was scheduled once
      const reminders = await reminderRepo.getActiveReminders();
      expect(reminders.length).toBe(1);
      expect(mockScheduler.scheduleReminder).toHaveBeenCalledTimes(1);
    });
  });

  describe('C. Local Execution & Partial Failure Handling', () => {
    it('executes approved local reminder and records notification ID', async () => {
      const conv = await convRepo.create({ title: 'Execution Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Drink Water',
        scheduledAt: new Date('2026-10-10T15:30:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      const execResult = await proposalExecutionService.approveAndExecute(proposal.id, 1);

      expect(execResult.success).toBe(true);
      expect(execResult.proposal.status).toBe('executed');
      expect(execResult.proposal.execution_status).toBe('success');
      expect(execResult.proposal.execution_result).toContain('os-notif-999');

      const reminders = await reminderRepo.getActiveReminders();
      expect(reminders.length).toBe(1);
      expect(reminders[0].title).toBe('Drink Water');
    });

    it('handles partial failure truthfully when persistence succeeds but notification scheduling fails', async () => {
      // Mock notification scheduling failure
      mockScheduler.scheduleReminder.mockResolvedValueOnce({
        success: false,
        error: 'OS Notification permission denied by user',
      });

      const conv = await convRepo.create({ title: 'Partial Failure Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Gym Workout',
        scheduledAt: new Date('2026-10-10T18:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      const execResult = await proposalExecutionService.approveAndExecute(proposal.id, 1);

      // Must NOT report complete success
      expect(execResult.success).toBe(false);
      expect(execResult.isPartialFailure).toBe(true);
      expect(execResult.proposal.status).toBe('failed');
      expect(execResult.proposal.execution_status).toBe('partial_failure');
      expect(execResult.proposal.execution_result).toContain('permission denied');

      // ARCHITECTURAL REQUIREMENT: Do NOT silently delete the valid persisted reminder!
      const reminders = await reminderRepo.getActiveReminders();
      expect(reminders.length).toBe(1);
      expect(reminders[0].title).toBe('Gym Workout');
    });

    it('recovers from partial failure via retryFailedProposal', async () => {
      // 1. Initial failure
      mockScheduler.scheduleReminder.mockResolvedValueOnce({
        success: false,
        error: 'Background service timeout',
      });

      const conv = await convRepo.create({ title: 'Recovery Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Dentist Checkup',
        scheduledAt: new Date('2026-10-10T17:00:00Z'),
        deliveryMethod: 'local',
        referenceTime: fixedNow,
      });

      const failResult = await proposalExecutionService.approveAndExecute(proposal.id, 1);
      expect(failResult.isPartialFailure).toBe(true);

      // 2. Scheduler now succeeds on retry
      mockScheduler.scheduleReminder.mockResolvedValueOnce({
        success: true,
        reminder: { id: 'rem-dentist' },
        notificationId: 'os-recovered-777',
      });

      const recoveryResult = await proposalExecutionService.retryFailedProposal(proposal.id);
      expect(recoveryResult.success).toBe(true);
      expect(recoveryResult.proposal.status).toBe('executed');
      expect(recoveryResult.proposal.execution_status).toBe('success');
      expect(recoveryResult.proposal.execution_result).toContain('os-recovered-777');
    });
  });

  describe('D. Cloud Delivery Execution & Fallback Bridge (Phase 4.6)', () => {
    it('executes cloud proposals via cloud bridge and falls back to local scheduler when cloud is unconfigured (explicit cloud)', async () => {
      const fetchSpy = jest.fn();
      (globalThis as any).fetch = fetchSpy;

      const conv = await convRepo.create({ title: 'Cloud Boundary Conv' });
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Sync to Cloud Calendar',
        scheduledAt: new Date('2026-10-10T19:00:00Z'),
        deliveryMethod: 'cloud',
        referenceTime: fixedNow,
      });

      expect(proposal.delivery_method).toBe('cloud');

      // User approves cloud delivery
      const result = await proposalExecutionService.approveAndExecute(proposal.id, 1);

      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.execution_status).toBe('executed_with_local_fallback');
      expect(result.message).toContain('fallback');
    });

    it('executes cloud proposals via cloud bridge and falls back to local scheduler when deliveryMethod is omitted (defaults to cloud)', async () => {
      const fetchSpy = jest.fn();
      (globalThis as any).fetch = fetchSpy;

      const conv = await convRepo.create({ title: 'Cloud Default Boundary Conv' });
      // deliveryMethod omitted -> defaults to cloud
      const proposal = await proposalService.createReminderProposal({
        conversationId: conv.id,
        title: 'Sync Default Cloud',
        scheduledAt: new Date('2026-10-10T19:00:00Z'),
        referenceTime: fixedNow,
      });

      expect(proposal.delivery_method).toBe('cloud');

      const result = await proposalExecutionService.approveAndExecute(proposal.id, 1);

      expect(result.success).toBe(true);
      expect(result.proposal.status).toBe('executed');
      expect(result.proposal.execution_status).toBe('executed_with_local_fallback');
      expect(result.message).toContain('fallback');
    });
  });

  describe('E. Chat Pipeline Proposal Staging Integration', () => {
    it('stages a reminder as a proposal defaulting to cloud, and executes on-device when manually toggled to local', async () => {
      const msgRepo = new MessageRepository(async () => db);
      const pipeline = new ChatPipelineService(
        msgRepo,
        convRepo,
        undefined,
        undefined,
        undefined,
        undefined,
        proposalRepo,
        proposalService
      );

      const conv = await convRepo.create({ title: 'Pipeline Proposal Conv' });

      // User asks to set a reminder
      const result = await pipeline.processMessage(
        conv.id,
        'Remind me to study physics at 7 PM',
        { stageAsProposal: true, referenceTime: fixedNow }
      );

      // Proposal is created and defaults to cloud!
      expect(result.proposal).toBeDefined();
      expect(result.proposal?.title).toContain('study physics');
      expect(result.proposal?.status).toBe('pending_approval');
      expect(result.proposal?.delivery_method).toBe('cloud');
      expect(result.assistantMessage.content).toContain('prepared a proposal');

      // CORE PRINCIPLE: 0 reminders persisted/scheduled before approval!
      const reminders = await reminderRepo.getActiveReminders();
      expect(reminders.length).toBe(0);

      // User can manually edit proposal to 'local' via UI toggle
      const editedProposal = await proposalService.editProposal(
        result.proposal!.id,
        result.proposal!.version,
        { deliveryMethod: 'local' },
        fixedNow
      );
      expect(editedProposal.delivery_method).toBe('local');

      // Now explicit user approval is performed on the local proposal
      const execResult = await proposalExecutionService.approveAndExecute(
        editedProposal.id,
        editedProposal.version
      );
      expect(execResult.success).toBe(true);
      expect(execResult.proposal.status).toBe('executed');

      // Now 1 reminder is active
      const activeReminders = await reminderRepo.getActiveReminders();
      expect(activeReminders.length).toBe(1);
      expect(activeReminders[0].title).toBe('study physics');
    });
  });

  describe('F. Phase 4.5.1 Remediation: Concurrency, Races, Crash Recovery & Retries', () => {
    describe('1. Atomic Transitions', () => {
      it('ensures only one of two concurrent transitions from the same state/version succeeds', async () => {
        const conv = await convRepo.create({ title: 'Concurrent Transitions' });
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Concurrent Task',
          scheduledAt: new Date('2026-10-10T16:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        // Two callers attempt to transition from 'pending_approval' to 'approved' simultaneously
        const results = await Promise.allSettled([
          proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1, {
            approval_timestamp: new Date().toISOString(),
          }),
          proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1, {
            approval_timestamp: new Date().toISOString(),
          }),
        ]);

        const fulfilled = results.filter((r) => r.status === 'fulfilled');
        const rejected = results.filter((r) => r.status === 'rejected');

        expect(fulfilled.length).toBe(1);
        expect(rejected.length).toBe(1);

        const errorReason = (rejected[0] as PromiseRejectedResult).reason;
        expect(errorReason.message).toMatch(/(Cannot transition proposal|Current status must be one of)/i);

        // Invariant: The proposal version was preserved and status is 'approved'
        const latest = await proposalRepo.getById(proposal.id);
        expect(latest?.status).toBe('approved');
        expect(latest?.version).toBe(1);
      });
    });

    describe('2. Edit vs Execution Races', () => {
      it('fails execution using stale version when edit wins the race', async () => {
        const conv = await convRepo.create({ title: 'Edit Race Conv' });
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Original Title',
          scheduledAt: new Date('2026-10-10T17:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        // Edit wins the race: increments version to 2 and resets to pending_approval
        const edited = await proposalService.editProposal(
          proposal.id,
          1,
          { title: 'Revised Title', scheduledAt: '2026-10-10T20:00:00Z' },
          fixedNow
        );
        expect(edited.version).toBe(2);
        expect(edited.status).toBe('pending_approval');

        // Execution caller with stale version 1 must be rejected atomically
        await expect(
          proposalExecutionService.approveAndExecute(proposal.id, 1)
        ).rejects.toThrow(/Version conflict: Proposal is at revision 2, but approval was requested for revision 1/i);

        // Verify that NO reminders were created for the stale proposal
        const reminders = await reminderRepo.getActiveReminders();
        expect(reminders.length).toBe(0);
      });

      it('fails edit with state conflict when execution wins the race', async () => {
        const conv = await convRepo.create({ title: 'Execution Wins Conv' });
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'First Plan',
          scheduledAt: new Date('2026-10-10T18:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        // Execution wins: transitions to executing / executed
        const execRes = await proposalExecutionService.approveAndExecute(proposal.id, 1);
        expect(execRes.success).toBe(true);

        // Edit attempt must fail atomically
        await expect(
          proposalService.editProposal(proposal.id, 1, { title: 'Late Edit' }, fixedNow)
        ).rejects.toThrow(/Cannot edit proposal in state 'executed'/i);

        // Verify the executed state and parameters remain uncorrupted
        const finalProp = await proposalRepo.getById(proposal.id);
        expect(finalProp?.status).toBe('executed');
        expect(finalProp?.title).toBe('Reminder: First Plan');
      });
    });

    describe('3. Proposal Crash Recovery', () => {
      it('Case A: recovers proposal stuck in executing with no reminder by marking it failed (safe to retry)', async () => {
        const conv = await convRepo.create({ title: 'Crash Case A' });
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Interrupted Before DB',
          scheduledAt: new Date('2026-10-10T18:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        // Simulate crash right after transitioning to executing, before reminder creation
        await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1);
        await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', 1);

        mockScheduler.getAllScheduledOsNotifications = jest.fn().mockResolvedValue([]);

        const recoverySummary = await proposalExecutionService.recoverInterruptedProposals(fixedNow);

        expect(recoverySummary.failedCount).toBe(1);
        expect(recoverySummary.details[0].outcome).toBe('marked_failed');

        const recovered = await proposalRepo.getById(proposal.id);
        expect(recovered?.status).toBe('failed');
        expect(recovered?.execution_status).toBe('failed');
        expect(recovered?.execution_result).toContain('Execution interrupted before reminder was saved');
      });

      it('Case B: recovers reminder with missing notification by scheduling when future', async () => {
        const conv = await convRepo.create({ title: 'Crash Case B' });
        const futureDate = new Date('2026-10-10T22:00:00Z');
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Future Study Reminder',
          scheduledAt: futureDate,
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        const actions = JSON.parse(proposal.proposed_actions);
        // Reminder was persisted before crash
        await reminderRepo.create({
          id: actions[0].id,
          title: actions[0].title,
          scheduled_at: futureDate.toISOString(),
          status: 'active',
        });

        // Proposal stuck in executing
        await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1);
        await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', 1);

        // OS has no notifications yet
        mockScheduler.getAllScheduledOsNotifications = jest.fn().mockResolvedValue([]);
        mockScheduler.scheduleReminder = jest.fn().mockResolvedValue({
          success: true,
          notificationId: 'os-future-recovered',
        });

        const summary = await proposalExecutionService.recoverInterruptedProposals(fixedNow);

        expect(summary.recoveredCount).toBe(1);
        expect(summary.details[0].outcome).toBe('repaired_to_executed');

        const recovered = await proposalRepo.getById(proposal.id);
        expect(recovered?.status).toBe('executed');
        expect(recovered?.execution_status).toBe('success');
      });

      it('Case B (Past Due): marks reminder missed and proposal partial_failure when interrupted reminder is past due', async () => {
        const conv = await convRepo.create({ title: 'Crash Case B Past Due' });
        const pastDate = new Date('2026-10-10T12:00:00Z'); // 2 hours before fixedNow
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Past Due Reminder',
          scheduledAt: pastDate,
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        const actions = JSON.parse(proposal.proposed_actions);
        await reminderRepo.create({
          id: actions[0].id,
          title: actions[0].title,
          scheduled_at: pastDate.toISOString(),
          status: 'active',
        });

        await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1);
        await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', 1);

        mockScheduler.getAllScheduledOsNotifications = jest.fn().mockResolvedValue([]);

        const summary = await proposalExecutionService.recoverInterruptedProposals(fixedNow);

        expect(summary.failedCount).toBe(1);
        expect(summary.details[0].outcome).toBe('marked_partial_failure');

        const recovered = await proposalRepo.getById(proposal.id);
        expect(recovered?.status).toBe('failed');
        expect(recovered?.execution_status).toBe('partial_failure');

        // Past due policy: reminder marked missed
        const rem = await reminderRepo.getById(actions[0].id);
        expect(rem?.status).toBe('missed');
      });

      it('Case C: recognizes already completed reminder and notification, repairing proposal to executed', async () => {
        const conv = await convRepo.create({ title: 'Crash Case C' });
        const futureDate = new Date('2026-10-10T20:00:00Z');
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Completed Task',
          scheduledAt: futureDate,
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        const actions = JSON.parse(proposal.proposed_actions);
        await reminderRepo.create({
          id: actions[0].id,
          title: actions[0].title,
          scheduled_at: futureDate.toISOString(),
          status: 'active',
          notification_id: 'os-notif-c',
        });

        await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1);
        await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', 1);

        // OS confirms notification exists
        mockScheduler.getAllScheduledOsNotifications = jest.fn().mockResolvedValue([
          { identifier: 'os-notif-c', content: { data: { reminderId: actions[0].id } } },
        ]);

        const summary = await proposalExecutionService.recoverInterruptedProposals(fixedNow);

        expect(summary.recoveredCount).toBe(1);
        const recovered = await proposalRepo.getById(proposal.id);
        expect(recovered?.status).toBe('executed');
        expect(recovered?.execution_status).toBe('success');
      });

      it('Case D: matches existing OS notification by reminderId metadata and repairs missing SQLite notification_id', async () => {
        const conv = await convRepo.create({ title: 'Crash Case D' });
        const futureDate = new Date('2026-10-10T21:00:00Z');
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Metadata Match Task',
          scheduledAt: futureDate,
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        const actions = JSON.parse(proposal.proposed_actions);
        // SQLite has reminder but notification_id is null (crashed before write)
        await reminderRepo.create({
          id: actions[0].id,
          title: actions[0].title,
          scheduled_at: futureDate.toISOString(),
          status: 'active',
          notification_id: null,
        });

        await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1);
        await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', 1);

        // OS has scheduled notification with matching reminderId
        mockScheduler.getAllScheduledOsNotifications = jest.fn().mockResolvedValue([
          {
            identifier: 'os-found-by-meta',
            content: { data: { reminderId: actions[0].id, source: 'personal-ai-assistant' } },
          },
        ]);

        const summary = await proposalExecutionService.recoverInterruptedProposals(fixedNow);

        expect(summary.recoveredCount).toBe(1);
        const recoveredProp = await proposalRepo.getById(proposal.id);
        expect(recoveredProp?.status).toBe('executed');

        // SQLite reminder was repaired
        const rem = await reminderRepo.getById(actions[0].id);
        expect(rem?.notification_id).toBe('os-found-by-meta');
      });

      it('Case F: marks uncertain outcome as failed requiring manual retry when OS enumeration fails', async () => {
        const conv = await convRepo.create({ title: 'Crash Case F' });
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Uncertain Task',
          scheduledAt: new Date('2026-10-10T20:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1);
        await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', 1);

        mockScheduler.getAllScheduledOsNotifications = jest.fn().mockRejectedValue(
          new Error('OS daemon communication failure')
        );

        const summary = await proposalExecutionService.recoverInterruptedProposals(fixedNow);

        expect(summary.failedCount).toBe(1);
        const recoveredProp = await proposalRepo.getById(proposal.id);
        expect(recoveredProp?.status).toBe('failed');
        expect(recoveredProp?.execution_result).toContain('unable to enumerate OS notifications');
      });

      it('never automatically executes unapproved or rejected proposals during recovery', async () => {
        const conv = await convRepo.create({ title: 'Safety Unapproved' });
        const pendingProp = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Pending Proposal',
          scheduledAt: new Date('2026-10-10T20:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        const rejectedProp = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Rejected Proposal',
          scheduledAt: new Date('2026-10-10T20:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });
        await proposalService.rejectProposal(rejectedProp.id, 1);

        mockScheduler.getAllScheduledOsNotifications = jest.fn().mockResolvedValue([]);

        await proposalExecutionService.recoverInterruptedProposals(fixedNow);

        const p1 = await proposalRepo.getById(pendingProp.id);
        const p2 = await proposalRepo.getById(rejectedProp.id);

        expect(p1?.status).toBe('pending_approval');
        expect(p2?.status).toBe('rejected');
      });
    });

    describe('4. Notification Retries & Duplicate Prevention', () => {
      it('treats already_scheduled as success when reminder already has an active notification ID', async () => {
        const conv = await convRepo.create({ title: 'Retry Already Scheduled' });
        const proposal = await proposalService.createReminderProposal({
          conversationId: conv.id,
          title: 'Retry Task',
          scheduledAt: new Date('2026-10-10T20:00:00Z'),
          deliveryMethod: 'local',
          referenceTime: fixedNow,
        });

        const actions = JSON.parse(proposal.proposed_actions);
        await reminderRepo.create({
          id: actions[0].id,
          title: actions[0].title,
          scheduled_at: actions[0].scheduled_at,
          status: 'active',
          notification_id: 'os-already-active-123',
        });

        // Mark proposal failed so retryFailedProposal can be tested
        await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', 1);
        await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', 1);
        await proposalRepo.transitionStatus(proposal.id, 'executing', 'failed', 1, {
          execution_status: 'partial_failure',
        });

        mockScheduler.scheduleReminder = jest.fn().mockResolvedValue({
          success: false,
          reason: 'already_scheduled',
          reminder: { id: actions[0].id, notification_id: 'os-already-active-123' },
        });

        const result = await proposalExecutionService.retryFailedProposal(proposal.id);

        expect(result.success).toBe(true);
        expect(result.proposal.status).toBe('executed');
        expect(result.proposal.execution_status).toBe('success');
      });

      describe('Phase 4.5.3 Reminder Collision Validation', () => {
        it('Case A: safely reuses existing reminder when ID, title, and scheduled_at are identical', async () => {
          const conv = await convRepo.create({ title: 'Identical Collision Conv' });
          const scheduledDate = new Date('2026-10-10T20:00:00Z');
          const proposal = await proposalService.createReminderProposal({
            conversationId: conv.id,
            title: 'Identical Task',
            scheduledAt: scheduledDate,
            deliveryMethod: 'local',
            referenceTime: fixedNow,
          });

          const actions = JSON.parse(proposal.proposed_actions);
          // Pre-existing reminder with genuinely identical parameters
          const existingReminder = await reminderRepo.create({
            id: actions[0].id,
            title: actions[0].title,
            scheduled_at: scheduledDate.toISOString(),
            status: 'active',
          });

          mockScheduler.scheduleReminder = jest.fn().mockResolvedValue({
            success: true,
            notificationId: 'os-reused-notif',
          });

          const execResult = await proposalExecutionService.approveAndExecute(proposal.id, 1);
          expect(execResult.success).toBe(true);
          expect(execResult.proposal.status).toBe('executed');

          // Verify existing reminder was reused safely and not duplicated
          const activeReminders = await reminderRepo.getActiveReminders();
          expect(activeReminders.length).toBe(1);
          expect(activeReminders[0].id).toBe(existingReminder.id);
          expect(activeReminders[0].title).toBe(actions[0].title);
          expect(activeReminders[0].scheduled_at).toBe(scheduledDate.toISOString());
        });

        it('Case B: rejects execution when same ID and title has different scheduled_at, preserving existing reminder', async () => {
          const conv = await convRepo.create({ title: 'Different ScheduledAt Conv' });
          const proposal = await proposalService.createReminderProposal({
            conversationId: conv.id,
            title: 'Rescheduled Task',
            scheduledAt: new Date('2026-10-10T22:00:00Z'), // Proposed time: 22:00
            deliveryMethod: 'local',
            referenceTime: fixedNow,
          });

          const actions = JSON.parse(proposal.proposed_actions);
          const originalTimestamp = '2026-10-10T18:00:00.000Z'; // Existing time: 18:00
          await reminderRepo.create({
            id: actions[0].id,
            title: actions[0].title, // Matching title
            scheduled_at: originalTimestamp,
            status: 'active',
          });

          // Execution must fail with a collision error
          await expect(
            proposalExecutionService.approveAndExecute(proposal.id, 1)
          ).rejects.toThrow(/Reminder collision: Existing reminder .* parameters do not match action/i);

          // Verify existing reminder remains unchanged
          const existing = await reminderRepo.getById(actions[0].id);
          expect(existing).not.toBeNull();
          expect(existing?.scheduled_at).toBe(originalTimestamp);
          expect(existing?.title).toBe(actions[0].title);
          expect(existing?.status).toBe('active');
        });

        it('Case C: rejects execution when same ID has different title but same scheduled_at, preserving existing reminder', async () => {
          const conv = await convRepo.create({ title: 'Different Title Conv' });
          const scheduledDate = new Date('2026-10-10T20:00:00Z');
          const proposal = await proposalService.createReminderProposal({
            conversationId: conv.id,
            title: 'Action Proposed Title',
            scheduledAt: scheduledDate,
            deliveryMethod: 'local',
            referenceTime: fixedNow,
          });

          const actions = JSON.parse(proposal.proposed_actions);
          await reminderRepo.create({
            id: actions[0].id,
            title: 'Completely Different Title',
            scheduled_at: scheduledDate.toISOString(),
            status: 'active',
          });

          // Execution must fail with a collision error
          await expect(
            proposalExecutionService.approveAndExecute(proposal.id, 1)
          ).rejects.toThrow(/Reminder collision: Existing reminder .* parameters do not match action/i);

          // Verify existing reminder remains unchanged
          const existing = await reminderRepo.getById(actions[0].id);
          expect(existing?.title).toBe('Completely Different Title');
          expect(existing?.scheduled_at).toBe(scheduledDate.toISOString());
        });

        it('Case D: verifies collision rejection does not create an additional reminder or schedule an additional OS notification', async () => {
          const conv = await convRepo.create({ title: 'No Side Effects Conv' });
          const proposal = await proposalService.createReminderProposal({
            conversationId: conv.id,
            title: 'Colliding Task D',
            scheduledAt: new Date('2026-10-10T21:00:00Z'),
            deliveryMethod: 'local',
            referenceTime: fixedNow,
          });

          const actions = JSON.parse(proposal.proposed_actions);
          const originalTime = '2026-10-10T19:00:00.000Z';
          await reminderRepo.create({
            id: actions[0].id,
            title: 'Original Title D',
            scheduled_at: originalTime,
            status: 'active',
          });

          mockScheduler.scheduleReminder = jest.fn();

          // Reject on collision
          await expect(
            proposalExecutionService.approveAndExecute(proposal.id, 1)
          ).rejects.toThrow(/Reminder collision/i);

          // Assert NO additional reminders created (remains exactly 1)
          const allReminders = await reminderRepo.list();
          expect(allReminders.length).toBe(1);
          expect(allReminders[0].id).toBe(actions[0].id);
          expect(allReminders[0].title).toBe('Original Title D');
          expect(allReminders[0].scheduled_at).toBe(originalTime);

          // Assert NO OS notifications were scheduled
          expect(mockScheduler.scheduleReminder).not.toHaveBeenCalled();
        });
      });
    });
  });

  describe('G. ProposalCard UI Component & Delivery Toggle', () => {
    const makeProposal = (overrides?: Partial<LocalProposal>): LocalProposal => ({
      id: 'prop-test-1',
      conversation_id: 'conv-test-1',
      message_id: null,
      proposal_type: 'reminder',
      title: 'Reminder: Test Proposal',
      description: 'Schedule a cloud reminder for "Test Proposal".',
      proposed_actions: JSON.stringify([
        {
          id: 'action-1',
          action_type: 'create_reminder',
          title: 'Test Proposal',
          scheduled_at: new Date('2026-10-15T10:00:00Z').toISOString(),
          delivery_method: 'cloud',
        },
      ]),
      delivery_method: 'cloud',
      feasibility_status: 'feasible',
      warnings: null,
      status: 'pending_approval',
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      approval_timestamp: null,
      execution_status: 'none',
      execution_result: null,
      ...overrides,
    });

    it('renders proposal card with Cloud delivery badge by default', () => {
      const proposal = makeProposal({ delivery_method: 'cloud' });
      const html = renderToStaticMarkup(
        React.createElement(ProposalCard, {
          proposal,
          onApprove: jest.fn(),
          onReject: jest.fn(),
          onEdit: jest.fn(),
        })
      );

      expect(html).toContain('☁️ Cloud Delivery');
      expect(html).not.toContain('📱 Local On-Device Delivery');
    });

    it('renders proposal card with Local delivery badge when manually set to local', () => {
      const proposal = makeProposal({ delivery_method: 'local' });
      const html = renderToStaticMarkup(
        React.createElement(ProposalCard, {
          proposal,
          onApprove: jest.fn(),
          onReject: jest.fn(),
          onEdit: jest.fn(),
        })
      );

      expect(html).toContain('📱 Local On-Device Delivery');
      expect(html).not.toContain('☁️ Cloud Delivery');
    });

    it('falls back gracefully to Cloud delivery if delivery_method is missing or undefined', () => {
      const proposal = makeProposal({ delivery_method: undefined as any });
      const html = renderToStaticMarkup(
        React.createElement(ProposalCard, {
          proposal,
          onApprove: jest.fn(),
          onReject: jest.fn(),
          onEdit: jest.fn(),
        })
      );

      expect(html).toContain('☁️ Cloud Delivery');
    });

    it('renders edit form with radio buttons for both Local Device and Cloud, pre-selecting Cloud by default', () => {
      const proposal = makeProposal();
      const html = renderToStaticMarkup(
        React.createElement(ProposalCard, {
          proposal,
          onApprove: jest.fn(),
          onReject: jest.fn(),
          onEdit: jest.fn(),
          initialEditing: true,
        })
      );

      // Verify delivery toggle label and radio buttons exist in edit mode
      expect(html).toContain('Delivery Method:');
      expect(html).toContain('📱 Local Device');
      expect(html).toContain('☁️ Cloud Delivery');
      expect(html).toContain('proposal-delivery-local-btn');
      expect(html).toContain('proposal-delivery-cloud-btn');
      expect(html).toContain('radiogroup');
    });

    describe('Multi-Session Schedule Plan Rendering', () => {
      const makeScheduleProposal = (overrides?: Partial<LocalProposal>): LocalProposal => ({
        id: 'prop-schedule-1',
        conversation_id: 'conv-test-1',
        message_id: null,
        proposal_type: 'schedule',
        title: 'Study Plan: Finals Prep',
        description: 'Comprehensive 3-session revision schedule.',
        proposed_actions: JSON.stringify([
          {
            id: 'session-1',
            action_type: 'create_reminder',
            title: 'Maths Exam',
            scheduled_at: '2026-10-15T10:00:00.000Z',
            duration_mins: 90,
            delivery_method: 'cloud',
          },
          {
            id: 'session-2',
            action_type: 'create_reminder',
            title: 'Physics Revision',
            scheduled_at: '2026-10-16T14:00:00.000Z',
            duration_mins: 60,
            delivery_method: 'cloud',
          },
          {
            id: 'session-3',
            action_type: 'create_reminder',
            title: 'Chemistry Lab Review',
            scheduled_at: '2026-10-17T09:00:00.000Z',
            duration_mins: 45,
            delivery_method: 'local',
          },
        ]),
        delivery_method: 'cloud',
        feasibility_status: 'feasible',
        warnings: null,
        status: 'pending_approval',
        version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        approval_timestamp: null,
        execution_status: 'none',
        execution_result: null,
        ...overrides,
      });

      it('renders multi-session Schedule Plan with session count, individual session titles, and duration badges', () => {
        const proposal = makeScheduleProposal();
        const html = renderToStaticMarkup(
          React.createElement(ProposalCard, {
            proposal,
            onApprove: jest.fn(),
            onReject: jest.fn(),
            onEdit: jest.fn(),
          })
        );

        // Header badge
        expect(html).toContain('📅 Schedule Plan');
        expect(html).toContain('v1');

        // Total count
        expect(html).toContain('3 Scheduled Sessions');

        // Individual session titles
        expect(html).toContain('Maths Exam');
        expect(html).toContain('Physics Revision');
        expect(html).toContain('Chemistry Lab Review');

        // Duration badges
        expect(html).toContain('90 min');
        expect(html).toContain('60 min');
        expect(html).toContain('45 min');

        // Preserves Human Approval Gate buttons
        expect(html).toContain('✓ Approve');
        expect(html).toContain('✕ Reject');
        expect(html).toContain('✎ Edit');
      });

      it('dispatches onApprove and onReject with correct proposal.id and version for schedule proposals', async () => {
        const proposal = makeScheduleProposal({ version: 2 });
        const onApprove = jest.fn().mockResolvedValue(undefined);
        const onReject = jest.fn().mockResolvedValue(undefined);

        let capturedApproveHandler: any = null;
        let capturedRejectHandler: any = null;

        const RN = require('react-native');
        const origTouchable = RN.TouchableOpacity;
        RN.TouchableOpacity = React.forwardRef((allProps: any, ref: any) => {
          if (allProps.testID === 'proposal-approve-btn') {
            capturedApproveHandler = allProps.onPress;
          }
          if (allProps.testID === 'proposal-reject-btn') {
            capturedRejectHandler = allProps.onPress;
          }
          // origTouchable is a forwardRef component, invoke it via React.createElement
          return React.createElement(origTouchable, { ...allProps, ref });
        });

        try {
          renderToStaticMarkup(
            React.createElement(ProposalCard, {
              proposal,
              onApprove,
              onReject,
            })
          );
        } finally {
          RN.TouchableOpacity = origTouchable;
        }

        expect(typeof capturedApproveHandler).toBe('function');
        expect(typeof capturedRejectHandler).toBe('function');

        // Exercise the component's internal handlers directly
        await capturedApproveHandler();
        expect(onApprove).toHaveBeenCalledTimes(1);
        expect(onApprove).toHaveBeenCalledWith('prop-schedule-1', 2);

        await capturedRejectHandler();
        expect(onReject).toHaveBeenCalledTimes(1);
        expect(onReject).toHaveBeenCalledWith('prop-schedule-1', 2);
      });
    });
  });
});
