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
import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { runMigrations } from '../db/schema';

describe('Chat Interface & Pipeline (ChatPipelineService)', () => {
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

  beforeEach(async () => {
    db = new InMemorySQLiteDatabase();
    await runMigrations(db);

    convRepo = new ConversationRepository(async () => db);
    msgRepo = new MessageRepository(async () => db);
    reminderRepo = new ReminderRepository(async () => db);
    memoryRepo = new MemoryRepository(async () => db);
    proposalRepo = new ProposalRepository(async () => db);
    proposalService = new ProposalService(proposalRepo);

    // Mock scheduler inside router
    const mockScheduler = {
      scheduleReminder: jest.fn().mockResolvedValue({ success: true, osNotificationId: 'os-123' }),
      cancelReminder: jest.fn().mockResolvedValue({ success: true }),
    } as any;

    router = new DeterministicRouter({
      reminderRepo,
      memoryRepo,
      scheduler: mockScheduler,
    });

    privacyService = new PrivacyPolicyService();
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
  });

  describe('Message Ordering, Persistence & History Reload', () => {
    it('creates and retrieves default conversation seamlessly', async () => {
      const conv = await chatPipeline.getOrCreateDefaultConversation();
      expect(conv.id).toBeDefined();
      expect(conv.title).toBe('New Conversation');

      // Calling again returns the same active conversation
      const sameConv = await chatPipeline.getOrCreateDefaultConversation();
      expect(sameConv.id).toBe(conv.id);
    });

    it('creates brand new conversations with distinct IDs', async () => {
      const conv1 = await chatPipeline.createNewConversation('Chat 1');
      const conv2 = await chatPipeline.createNewConversation('Chat 2');

      expect(conv1.id).not.toBe(conv2.id);
      expect(conv1.title).toBe('Chat 1');
      expect(conv2.title).toBe('Chat 2');
    });

    it('maintains strict chronological ordering of messages', async () => {
      const conv = await chatPipeline.createNewConversation();

      // Send message 1
      await chatPipeline.processMessage(conv.id, 'Help');
      // Send message 2
      await chatPipeline.processMessage(conv.id, 'What do you remember?');

      const messages = await chatPipeline.getMessages(conv.id);
      expect(messages.length).toBe(4); // 2 user + 2 assistant messages

      expect(messages[0].role).toBe('user');
      expect(messages[0].content).toBe('Help');
      expect(messages[1].role).toBe('assistant');
      expect(messages[2].role).toBe('user');
      expect(messages[2].content).toBe('What do you remember?');
      expect(messages[3].role).toBe('assistant');

      // Verify timestamps are non-decreasing
      expect(new Date(messages[0].created_at).getTime()).toBeLessThanOrEqual(
        new Date(messages[1].created_at).getTime()
      );
      expect(new Date(messages[1].created_at).getTime()).toBeLessThanOrEqual(
        new Date(messages[2].created_at).getTime()
      );
    });

    it('rejects empty input without creating database records', async () => {
      const conv = await chatPipeline.createNewConversation();

      await expect(chatPipeline.processMessage(conv.id, '   ')).rejects.toThrow(
        'Message content cannot be empty.'
      );

      const messages = await chatPipeline.getMessages(conv.id);
      expect(messages.length).toBe(0);
    });
  });

  describe('Deterministic-First Pipeline Flow', () => {
    it('handles reminder creation locally without calling Gemini or external network', async () => {
      const conv = await chatPipeline.createNewConversation();
      const geminiSpy = jest.spyOn(geminiService, 'generateResponse');

      const result = await chatPipeline.processMessage(conv.id, 'Remind me to study at 8 PM');

      expect(result.route).toBe('deterministic');
      expect(result.userMessage.content).toBe('Remind me to study at 8 PM');
      expect(result.assistantMessage.content).toContain('study');
      expect(result.assistantMessage.route).toBe('deterministic');

      // Gemini client was NEVER called
      expect(geminiSpy).not.toHaveBeenCalled();

      // Verify reminder is in SQLite
      const reminders = await reminderRepo.getActiveReminders();
      expect(reminders.length).toBe(1);
    });
  });

  describe('Strict Privacy Enforcement in Chat Pipeline', () => {
    it('blocks external AI when Strict Privacy Mode is ON and explains restriction', async () => {
      const conv = await chatPipeline.createNewConversation();
      jest.spyOn(privacyService, 'isStrictPrivacyModeEnabled').mockResolvedValue(true);
      const geminiSpy = jest.spyOn(geminiService, 'generateResponse');

      // Complex query that cannot be handled deterministically
      const result = await chatPipeline.processMessage(
        conv.id,
        'Design a comprehensive training program for a marathon'
      );

      expect(result.route).toBe('local');
      expect(result.assistantMessage.route).toBe('local');
      expect(result.assistantMessage.content).toContain('Strict Privacy Mode is enabled');
      expect(geminiSpy).not.toHaveBeenCalled();

      // Messages are still safely persisted in SQLite
      const msgs = await chatPipeline.getMessages(conv.id);
      expect(msgs.length).toBe(2);
    });

    it('escalates to Gemini when Strict Privacy Mode is OFF and attaches minimal context', async () => {
      const conv = await chatPipeline.createNewConversation();
      jest.spyOn(privacyService, 'isStrictPrivacyModeEnabled').mockResolvedValue(false);

      // Add a relevant memory
      await memoryRepo.create({
        memory_type: 'fact',
        content: 'User has knee joint pain during intense running workouts.',
      });

      const geminiSpy = jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
        success: true,
        route: 'gemini',
        text: 'Given your knee joint pain, I recommend low-impact cycling alongside running...',
      });

      const result = await chatPipeline.processMessage(
        conv.id,
        'Design a running workout schedule for me'
      );

      expect(result.route).toBe('gemini');
      expect(result.assistantMessage.route).toBe('gemini');
      expect(result.assistantMessage.content).toContain('knee joint pain');

      expect(geminiSpy).toHaveBeenCalledTimes(1);
      const callArg = geminiSpy.mock.calls[0][0];
      expect(callArg.prompt).toBe('Design a running workout schedule for me');
      expect(callArg.memoryContext).toContain('knee joint pain');
    });

    it('handles Gemini failure by persisting informative error without losing user message', async () => {
      const conv = await chatPipeline.createNewConversation();
      jest.spyOn(privacyService, 'isStrictPrivacyModeEnabled').mockResolvedValue(false);

      jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
        success: false,
        route: 'error',
        error: 'Network timeout',
      });

      const result = await chatPipeline.processMessage(
        conv.id,
        'Explain blockchain distributed consensus mechanisms'
      );

      expect(result.route).toBe('gemini_error');
      expect(result.assistantMessage.route).toBe('gemini_error');
      expect(result.assistantMessage.content).toContain('Unable to complete external reasoning');
      expect(result.assistantMessage.content).toContain('safely preserved in local history');

      // User message is preserved
      const msgs = await chatPipeline.getMessages(conv.id);
      expect(msgs.length).toBe(2);
      expect(msgs[0].content).toBe('Explain blockchain distributed consensus mechanisms');
    });

    it('stages multi-session schedule proposal when Gemini returns a proposal plan for "Plan my exam sprint: Maths on Dec 1, Physics on Dec 3"', async () => {
      const conv = await chatPipeline.createNewConversation();
      jest.spyOn(privacyService, 'isStrictPrivacyModeEnabled').mockResolvedValue(false);

      const mockPlan = {
        title: 'Exam Sprint Study Plan',
        explanation: 'Here is your structured exam sprint study plan for Maths and Physics.',
        sessions: [
          {
            title: 'Maths Revision',
            scheduled_at: '2026-12-01T09:00:00Z',
            duration_minutes: 120,
          },
          {
            title: 'Physics Revision',
            scheduled_at: '2026-12-03T14:00:00Z',
            duration_minutes: 90,
          },
        ],
      };

      const geminiSpy = jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
        success: true,
        route: 'gemini',
        text: 'Plan summary text',
        proposalPlan: mockPlan,
      });

      const refDate = new Date('2026-11-24T10:00:00Z');
      const result = await chatPipeline.processMessage(
        conv.id,
        'Plan my exam sprint: Maths on Dec 1, Physics on Dec 3',
        { referenceTime: refDate }
      );

      // Verify messages created
      expect(result.userMessage).toBeDefined();
      expect(result.userMessage.content).toBe('Plan my exam sprint: Maths on Dec 1, Physics on Dec 3');
      expect(result.assistantMessage).toBeDefined();
      expect(result.assistantMessage.content).toBe(mockPlan.explanation);
      expect(result.assistantMessage.id).toBeDefined();

      // Verify proposal staging
      expect(result.proposal).toBeDefined();
      expect(result.proposal!.proposal_type).toBe('schedule');
      expect(result.proposal!.status).toBe('pending_approval');
      expect(result.proposal!.message_id).toBe(result.assistantMessage.id);
      expect(result.proposal!.title).toBe('Exam Sprint Study Plan');

      // Verify proposed actions in the proposal
      const actions = JSON.parse(result.proposal!.proposed_actions);
      expect(actions).toHaveLength(2);
      expect(actions[0].title).toBe('Maths Revision');
      expect(actions[0].duration_mins).toBe(120);
      expect(actions[1].title).toBe('Physics Revision');
      expect(actions[1].duration_mins).toBe(90);

      // Verify proposal is stored in repo and linked
      const storedProposals = await chatPipeline.getProposals(conv.id);
      expect(storedProposals).toHaveLength(1);
      expect(storedProposals[0].id).toBe(result.proposal!.id);
      expect(storedProposals[0].message_id).toBe(result.assistantMessage.id);
    });

    it('catches proposal staging error and continues gracefully with proposal: undefined', async () => {
      const conv = await convRepo.create({ title: 'Proposal Staging Error Test' });
      jest.spyOn(privacyService, 'isStrictPrivacyModeEnabled').mockResolvedValue(false);

      const mockPlan = {
        title: 'Crash Plan',
        explanation: 'Here is your study plan explanation.',
        sessions: [
          {
            title: 'Session 1',
            scheduled_at: '2026-12-01T10:00:00Z',
            duration_minutes: 60,
          },
        ],
      };

      jest.spyOn(geminiService, 'generateResponse').mockResolvedValueOnce({
        success: true,
        route: 'gemini',
        text: 'Plan summary text',
        proposalPlan: mockPlan,
      });

      // Force proposalSvc.createScheduleProposal to throw
      jest.spyOn(proposalService, 'createScheduleProposal').mockRejectedValueOnce(
        new Error('Database lock error during proposal staging')
      );

      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await chatPipeline.processMessage(
        conv.id,
        'Plan my study sprint',
        { referenceTime: new Date('2026-11-24T10:00:00Z') }
      );

      expect(result.userMessage).toBeDefined();
      expect(result.assistantMessage).toBeDefined();
      expect(result.assistantMessage.content).toBe(mockPlan.explanation);
      expect(result.route).toBe('gemini');
      expect(result.proposal).toBeUndefined();
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        '[ChatPipelineService] Failed to stage schedule proposal:',
        expect.any(Error)
      );

      consoleWarnSpy.mockRestore();
    });
  });
});
