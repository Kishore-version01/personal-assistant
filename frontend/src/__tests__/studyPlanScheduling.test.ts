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

import { ChatPipelineService } from '../services/chatPipeline';
import { ConversationRepository } from '../db/repositories/conversationRepository';
import { MessageRepository } from '../db/repositories/messageRepository';
import { ReminderRepository } from '../db/repositories/reminderRepository';
import { MemoryRepository } from '../db/repositories/memoryRepository';
import { DeterministicRouter } from '../services/deterministicRouter';
import { PrivacyPolicyService } from '../services/privacyPolicy';
import { LocalMemoryRetrievalService } from '../services/memoryRetrieval';
import { GeminiChatService } from '../services/geminiClient';
import { ProposalRepository } from '../db/repositories/proposalRepository';
import { ProposalService } from '../services/proposalService';
import { ProposalExecutionService } from '../services/proposalExecutionService';
import { LocalNotificationScheduler } from '../services/localScheduler';
import { CloudCommitClient } from '../services/cloudCommitClient';
import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { runMigrations } from '../db/schema';
import { DatabaseManager } from '../db/database';

describe('End-to-End Multi-Event Study Plan Scheduling Suite (Task 4)', () => {
  let db: InMemorySQLiteDatabase;
  let convRepo: ConversationRepository;
  let msgRepo: MessageRepository;
  let reminderRepo: ReminderRepository;
  let memoryRepo: MemoryRepository;
  let proposalRepo: ProposalRepository;
  let proposalService: ProposalService;
  let router: DeterministicRouter;
  let privacyService: PrivacyPolicyService;
  let memoryRetriever: LocalMemoryRetrievalService;
  let geminiService: GeminiChatService;
  let chatPipeline: ChatPipelineService;
  let proposalExecutionService: ProposalExecutionService;
  let mockScheduler: any;

  // Suppress expected console.error during fallback in tests
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(async () => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await DatabaseManager.resetInstanceForTesting();
    db = new InMemorySQLiteDatabase();
    await runMigrations(db);
    DatabaseManager.getInstance().setCustomProvider(async () => db);

    convRepo = new ConversationRepository(async () => db);
    msgRepo = new MessageRepository(async () => db);
    reminderRepo = new ReminderRepository(async () => db);
    memoryRepo = new MemoryRepository(async () => db);
    proposalRepo = new ProposalRepository(async () => db);
    proposalService = new ProposalService(proposalRepo);

    mockScheduler = {
      schedule: jest.fn().mockResolvedValue({ success: true, osNotificationId: 'os-notif-101' }),
      scheduleReminder: jest.fn().mockResolvedValue({ success: true, osNotificationId: 'os-notif-101' }),
      cancelReminder: jest.fn().mockResolvedValue({ success: true }),
    };

    router = new DeterministicRouter({
      reminderRepo,
      memoryRepo,
      scheduler: mockScheduler,
    });

    privacyService = new PrivacyPolicyService();
    jest.spyOn(privacyService, 'isStrictPrivacyModeEnabled').mockResolvedValue(false);

    memoryRetriever = new LocalMemoryRetrievalService(memoryRepo);
    geminiService = new GeminiChatService();

    chatPipeline = new ChatPipelineService(
      msgRepo,
      convRepo,
      router,
      privacyService,
      memoryRetriever,
      geminiService,
      proposalRepo,
      proposalService
    );

    proposalExecutionService = new ProposalExecutionService(
      proposalRepo,
      reminderRepo,
      mockScheduler as unknown as LocalNotificationScheduler
    );
  });

  afterEach(async () => {
    consoleErrorSpy.mockRestore();
    await DatabaseManager.resetInstanceForTesting();
  });

  it('processes complex study plan from Gemini, stages proposal, and executes all sessions upon user approval', async () => {
    // 1. Mock Gemini responding with create_schedule_proposal containing 3 sessions
    const mockStudyPlan = {
      title: 'Exam Study Plan',
      explanation: 'Here is your balanced 3-day exam preparation plan covering Maths, Physics, and Chemistry.',
      sessions: [
        {
          title: 'Maths Deep Dive',
          scheduled_at: '2026-11-25T10:00:00Z',
          duration_minutes: 120,
        },
        {
          title: 'Physics Formula Revision',
          scheduled_at: '2026-11-26T14:00:00Z',
          duration_minutes: 90,
        },
        {
          title: 'Chemistry Past Papers',
          scheduled_at: '2026-11-27T09:00:00Z',
          duration_minutes: 120,
        },
      ],
    };

    jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
      success: true,
      route: 'gemini',
      text: mockStudyPlan.explanation,
      proposalPlan: mockStudyPlan,
    });

    const conversation = await chatPipeline.createNewConversation('Exam Prep');

    // 2. Send message: "Create a study plan for my exams next week" to chatPipelineService.processMessage
    const referenceTime = new Date('2026-11-24T08:00:00Z');
    const result = await chatPipeline.processMessage(
      conversation.id,
      'Create a study plan for my exams next week',
      { referenceTime }
    );

    // 3. Assert result has route: 'gemini', assistant message explains strategy, and proposal is staged with status: 'pending_approval'
    expect(result.route).toBe('gemini');
    expect(result.assistantMessage).toBeDefined();
    expect(result.assistantMessage.content).toBe(mockStudyPlan.explanation);
    expect(result.assistantMessage.route).toBe('gemini');

    expect(result.proposal).toBeDefined();
    const proposal = result.proposal!;
    expect(proposal.proposal_type).toBe('schedule');
    expect(proposal.status).toBe('pending_approval');
    expect(proposal.title).toBe('Exam Study Plan');
    expect(proposal.message_id).toBe(result.assistantMessage.id);

    const proposedActions = JSON.parse(proposal.proposed_actions);
    expect(proposedActions).toHaveLength(3);
    expect(proposedActions[0].title).toBe('Maths Deep Dive');
    expect(proposedActions[0].scheduled_at).toBe('2026-11-25T10:00:00.000Z');
    expect(proposedActions[0].duration_mins).toBe(120);

    expect(proposedActions[1].title).toBe('Physics Formula Revision');
    expect(proposedActions[1].scheduled_at).toBe('2026-11-26T14:00:00.000Z');
    expect(proposedActions[1].duration_mins).toBe(90);

    expect(proposedActions[2].title).toBe('Chemistry Past Papers');
    expect(proposedActions[2].scheduled_at).toBe('2026-11-27T09:00:00.000Z');
    expect(proposedActions[2].duration_mins).toBe(120);

    // 4. Assert reminderRepo.list() is initially empty (Rule 2 invariant: Zero silent execution before approval)
    const initialReminders = await reminderRepo.list();
    expect(initialReminders).toHaveLength(0);

    // 5. User calls proposalExecutionService.approveAndExecute(proposal.id, proposal.version)
    const execResult = await proposalExecutionService.approveAndExecute(
      proposal.id,
      proposal.version
    );

    // 6. Assert reminderRepo.list() contains all 3 reminders with exact titles, timestamps, and durations
    expect(execResult.success).toBe(true);

    const scheduledReminders = await reminderRepo.list();
    expect(scheduledReminders).toHaveLength(3);

    // Reminders are sorted chronologically by scheduled_at ascending
    expect(scheduledReminders[0].title).toBe('Maths Deep Dive');
    expect(scheduledReminders[0].scheduled_at).toBe('2026-11-25T10:00:00.000Z');
    expect(scheduledReminders[0].duration_mins).toBe(120);
    expect(scheduledReminders[0].status).toBe('active');

    expect(scheduledReminders[1].title).toBe('Physics Formula Revision');
    expect(scheduledReminders[1].scheduled_at).toBe('2026-11-26T14:00:00.000Z');
    expect(scheduledReminders[1].duration_mins).toBe(90);
    expect(scheduledReminders[1].status).toBe('active');

    expect(scheduledReminders[2].title).toBe('Chemistry Past Papers');
    expect(scheduledReminders[2].scheduled_at).toBe('2026-11-27T09:00:00.000Z');
    expect(scheduledReminders[2].duration_mins).toBe(120);
    expect(scheduledReminders[2].status).toBe('active');

    // Verify local OS scheduler was triggered for all 3 sessions
    const totalScheduleCalls =
      mockScheduler.schedule.mock.calls.length + mockScheduler.scheduleReminder.mock.calls.length;
    expect(totalScheduleCalls).toBe(3);

    // 7. Assert proposal status is updated to 'executed'
    expect(execResult.proposal.status).toBe('executed');
    const finalProposal = await proposalRepo.getById(proposal.id);
    expect(finalProposal).not.toBeNull();
    expect(finalProposal!.status).toBe('executed');
    expect(finalProposal!.approval_timestamp).not.toBeNull();
  });

  it('enforces Rule 1 (Zero-AI Cloud Backend): verifies cloud payload contains only sanitized schedule items with zero prompts or conversation leakage', async () => {
    const mockStudyPlan = {
      title: 'Cloud Exam Schedule',
      explanation: 'Strategy: 3 focused revision blocks.',
      sessions: [
        {
          title: 'Maths Deep Dive',
          scheduled_at: '2026-11-25T10:00:00Z',
          duration_minutes: 120,
        },
        {
          title: 'Physics Formula Revision',
          scheduled_at: '2026-11-26T14:00:00Z',
          duration_minutes: 90,
        },
        {
          title: 'Chemistry Past Papers',
          scheduled_at: '2026-11-27T09:00:00Z',
          duration_minutes: 120,
        },
      ],
    };

    jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
      success: true,
      route: 'gemini',
      text: mockStudyPlan.explanation,
      proposalPlan: mockStudyPlan,
    });

    const conv = await chatPipeline.createNewConversation();
    const result = await chatPipeline.processMessage(
      conv.id,
      'Create a study plan for my exams next week'
    );

    expect(result.proposal).toBeDefined();
    const proposal = result.proposal!;

    // Mock cloud commit client
    const mockCommitPlan = jest.fn().mockResolvedValue({
      outcome: 'server_accepted',
      approvalId: proposal.id,
      sessionsCreated: 3,
      isIdempotentReplay: false,
      delivery: {
        serverPersisted: true,
        notificationProviderAccepted: false,
        deviceReceived: 'unknown',
        userViewed: 'unknown',
      },
    });

    const mockCloudClient = {
      commitPlan: mockCommitPlan,
    } as unknown as CloudCommitClient;

    const execResult = await proposalExecutionService.approveAndExecute(
      proposal.id,
      proposal.version,
      mockCloudClient
    );

    expect(execResult.success).toBe(true);
    expect(execResult.proposal.status).toBe('executed');
    expect(mockCommitPlan).toHaveBeenCalledTimes(1);

    const committedProposalArg = mockCommitPlan.mock.calls[0][0];
    const committedActions = JSON.parse(committedProposalArg.proposed_actions);
    expect(committedActions).toHaveLength(3);

    // Verify ZERO conversation text, user prompt, or model reasoning is transmitted
    for (const action of committedActions) {
      expect(action).not.toHaveProperty('prompt');
      expect(action).not.toHaveProperty('conversation');
      expect(action).not.toHaveProperty('messages');
      expect(action).not.toHaveProperty('reasoning');
      expect(action).toHaveProperty('title');
      expect(action).toHaveProperty('scheduled_at');
      expect(action).toHaveProperty('duration_mins');
    }
  });

  it('enforces Rule 2 (Invariable Human Approval Gate): rejects unapproved proposals and leaves reminderRepo empty if user rejects', async () => {
    const mockStudyPlan = {
      title: 'Rejected Plan',
      explanation: 'Draft plan to be rejected.',
      sessions: [
        {
          title: 'Maths Deep Dive',
          scheduled_at: '2026-11-25T10:00:00Z',
          duration_minutes: 120,
        },
      ],
    };

    jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
      success: true,
      route: 'gemini',
      text: mockStudyPlan.explanation,
      proposalPlan: mockStudyPlan,
    });

    const conv = await chatPipeline.createNewConversation();
    const result = await chatPipeline.processMessage(
      conv.id,
      'Create a study plan for my exams next week'
    );

    const proposal = result.proposal!;

    // User explicitly rejects the proposal
    await proposalService.rejectProposal(proposal.id, proposal.version);

    // Attempting to execute the rejected proposal must fail
    await expect(
      proposalExecutionService.approveAndExecute(proposal.id, proposal.version)
    ).rejects.toThrow(/Cannot approve proposal in state 'rejected'/);

    // Rule 2 Invariant: reminderRepo remains completely empty
    const reminders = await reminderRepo.list();
    expect(reminders).toHaveLength(0);
  });

  it('enforces Rule 3 (Zero Timestamp Hallucination): verifies concrete ISO-8601 timestamps and durations are accurately preserved', async () => {
    const mockStudyPlan = {
      title: 'Precision Timestamp Test Plan',
      explanation: 'Precision timestamps.',
      sessions: [
        {
          title: 'Maths Deep Dive',
          scheduled_at: '2026-11-25T10:00:00Z',
          duration_minutes: 120,
        },
        {
          title: 'Physics Formula Revision',
          scheduled_at: '2026-11-26T14:00:00Z',
          duration_minutes: 90,
        },
        {
          title: 'Chemistry Past Papers',
          scheduled_at: '2026-11-27T09:00:00Z',
          duration_minutes: 120,
        },
      ],
    };

    jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
      success: true,
      route: 'gemini',
      text: mockStudyPlan.explanation,
      proposalPlan: mockStudyPlan,
    });

    const conv = await chatPipeline.createNewConversation();
    const result = await chatPipeline.processMessage(
      conv.id,
      'Create a study plan for my exams next week'
    );

    const proposal = result.proposal!;
    await proposalExecutionService.approveAndExecute(proposal.id, proposal.version);

    const reminders = await reminderRepo.list();
    expect(reminders).toHaveLength(3);

    // Check exact UTC millisecond timestamps
    expect(new Date(reminders[0].scheduled_at).getTime()).toBe(
      Date.parse('2026-11-25T10:00:00Z')
    );
    expect(new Date(reminders[1].scheduled_at).getTime()).toBe(
      Date.parse('2026-11-26T14:00:00Z')
    );
    expect(new Date(reminders[2].scheduled_at).getTime()).toBe(
      Date.parse('2026-11-27T09:00:00Z')
    );

    // Check durations
    expect(reminders[0].duration_mins).toBe(120);
    expect(reminders[1].duration_mins).toBe(90);
    expect(reminders[2].duration_mins).toBe(120);
  });

  it('blocks duplicate concurrent execution and enforces version mismatch detection', async () => {
    const mockStudyPlan = {
      title: 'Version Conflict Plan',
      explanation: 'Testing idempotency and version conflicts.',
      sessions: [
        {
          title: 'Session 1',
          scheduled_at: '2026-11-25T10:00:00Z',
          duration_minutes: 60,
        },
      ],
    };

    jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
      success: true,
      route: 'gemini',
      text: mockStudyPlan.explanation,
      proposalPlan: mockStudyPlan,
    });

    const conv = await chatPipeline.createNewConversation();
    const result = await chatPipeline.processMessage(
      conv.id,
      'Create a study plan for my exams next week'
    );

    const proposal = result.proposal!;

    // Wrong version rejection
    await expect(
      proposalExecutionService.approveAndExecute(proposal.id, 999)
    ).rejects.toThrow(/Version conflict/);

    // First execution succeeds
    const res1 = await proposalExecutionService.approveAndExecute(proposal.id, proposal.version);
    expect(res1.success).toBe(true);

    // Second execution on already executed proposal is blocked
    await expect(
      proposalExecutionService.approveAndExecute(proposal.id, proposal.version)
    ).rejects.toThrow(/Cannot approve proposal in state 'executed'/);
  });
});
