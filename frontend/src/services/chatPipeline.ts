import { MessageRepository } from '../db/repositories/messageRepository';
import { ConversationRepository } from '../db/repositories/conversationRepository';
import { ProposalRepository } from '../db/repositories/proposalRepository';
import { LocalMessage, LocalConversation, LocalProposal } from '../db/types';
import { deterministicRouter, DeterministicRouter, parseReminderIntent } from './deterministicRouter';
import { privacyPolicyService, PrivacyPolicyService } from './privacyPolicy';
import { localMemoryRetrievalService, LocalMemoryRetrievalService } from './memoryRetrieval';
import { geminiChatService, GeminiChatService } from './geminiClient';
import { proposalService, ProposalService } from './proposalService';

export interface ProcessMessageOptions {
  stageAsProposal?: boolean;
  referenceTime?: Date;
}

export interface ChatPipelineResult {
  userMessage: LocalMessage;
  assistantMessage: LocalMessage;
  route: 'deterministic' | 'gemini' | 'local' | 'gemini_error';
  proposal?: LocalProposal;
}

export class ChatPipelineService {
  constructor(
    private messageRepo: MessageRepository = new MessageRepository(),
    private conversationRepo: ConversationRepository = new ConversationRepository(),
    private router: DeterministicRouter = deterministicRouter,
    private privacyPolicy: PrivacyPolicyService = privacyPolicyService,
    private memoryRetriever: LocalMemoryRetrievalService = localMemoryRetrievalService,
    private geminiClient: GeminiChatService = geminiChatService,
    private proposalRepo: ProposalRepository = new ProposalRepository(),
    private proposalSvc: ProposalService = proposalService
  ) {}

  /**
   * Retrieves the most recent active conversation or creates a default one.
   */
  async getOrCreateDefaultConversation(): Promise<LocalConversation> {
    const conversations = await this.conversationRepo.list();
    if (conversations.length > 0) {
      return conversations[0];
    }
    return await this.conversationRepo.create({
      title: 'New Conversation',
    });
  }

  /**
   * Creates a brand new conversation.
   */
  async createNewConversation(title?: string): Promise<LocalConversation> {
    return await this.conversationRepo.create({
      title: title ?? 'New Conversation',
    });
  }

  /**
   * Retrieves messages for a conversation in chronological order.
   */
  async getMessages(conversationId: string): Promise<LocalMessage[]> {
    return await this.messageRepo.listByConversation(conversationId);
  }

  /**
   * Retrieves proposals associated with a conversation.
   */
  async getProposals(conversationId: string): Promise<LocalProposal[]> {
    return await this.proposalRepo.listByConversation(conversationId);
  }

  /**
   * Retrieves a single proposal by ID.
   */
  async getProposalById(id: string): Promise<LocalProposal | null> {
    return await this.proposalRepo.getById(id);
  }

  /**
   * Processes a user chat message through the deterministic-first, privacy-enforced pipeline.
   *
   * LIFECYCLE:
   * 1. Validate input text.
   * 2. Persist user message in SQLite.
   * 3. Evaluate deterministic router / proposal staging on-device:
   *    - If stageAsProposal is requested and message is a reminder intent:
   *      stages a LocalProposal in 'pending_approval' state WITHOUT executing it.
   *    - Otherwise evaluates deterministic router directly.
   * 4. If handled deterministically -> persist and return local result (0 network calls).
   * 5. If external reasoning needed -> evaluate Strict Privacy Mode:
   *    - If ON -> return privacy limitation response (0 network calls).
   *    - If OFF -> retrieve minimal relevant memory -> call Gemini with bounded context.
   * 6. Persist assistant message in SQLite and return.
   */
  async processMessage(
    conversationId: string,
    text: string,
    options?: ProcessMessageOptions
  ): Promise<ChatPipelineResult> {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('Message content cannot be empty.');
    }

    // 1. Ensure conversation exists
    let conversation = await this.conversationRepo.getById(conversationId);
    if (!conversation) {
      conversation = await this.conversationRepo.create({
        id: conversationId,
        title: trimmed.slice(0, 30),
      });
    }

    // 2. Persist user message in SQLite
    const userMessage = await this.messageRepo.create({
      conversation_id: conversation.id,
      role: 'user',
      content: trimmed,
      route: null,
    });

    // 3. Stage 1: Proposal Gating & Deterministic Router
    if (options?.stageAsProposal) {
      const reminderIntent = parseReminderIntent(trimmed, options.referenceTime);
      if (reminderIntent) {
        // Prepare proposed action in pending_approval state — DO NOT EXECUTE
        const proposal = await this.proposalSvc.createReminderProposal({
          conversationId: conversation.id,
          title: reminderIntent.title,
          scheduledAt: reminderIntent.targetDate,
          referenceTime: options.referenceTime,
        });

        const timeStr = reminderIntent.targetDate.toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        });

        const assistantMessage = await this.messageRepo.create({
          conversation_id: conversation.id,
          role: 'assistant',
          content: `I've prepared a proposal to remind you to "${reminderIntent.title}" at ${timeStr}. Please review the proposal card and approve below.`,
          route: 'deterministic',
        });

        // Link proposal with assistant message
        const updatedProposal = await this.proposalRepo.update(proposal.id, {
          // Keep updated
        });
        if (updatedProposal) {
          await this.proposalRepo.transitionStatus(
            proposal.id,
            'pending_approval',
            'pending_approval',
            proposal.version,
            { message_id: assistantMessage.id }
          ).catch(() => {});
        }

        const freshProp = (await this.proposalRepo.getById(proposal.id)) ?? proposal;

        return {
          userMessage,
          assistantMessage,
          route: 'deterministic',
          proposal: freshProp,
        };
      }
    }

    const routerResult = await this.router.routeAndExecute(trimmed, options?.referenceTime);

    if (routerResult.handled) {
      const assistantMessage = await this.messageRepo.create({
        conversation_id: conversation.id,
        role: 'assistant',
        content: routerResult.response ?? 'Action executed.',
        route: 'deterministic',
      });

      return {
        userMessage,
        assistantMessage,
        route: 'deterministic',
      };
    }


    // 4. Stage 2: Privacy Policy Evaluation before External AI Escalation
    const isStrictActive = await this.privacyPolicy.isStrictPrivacyModeEnabled();

    if (isStrictActive) {
      const privacyExplanation =
        'Strict Privacy Mode is enabled. This request requires external AI reasoning, but sending personal data outside your device is blocked by your privacy policy.\n\nYou can adjust this in Settings if you wish to allow external AI reasoning.';

      const assistantMessage = await this.messageRepo.create({
        conversation_id: conversation.id,
        role: 'assistant',
        content: privacyExplanation,
        route: 'local',
      });

      return {
        userMessage,
        assistantMessage,
        route: 'local',
      };
    }

    // 5. Stage 3: Strict Privacy Mode is OFF -> Retrieve Minimal Context & Call Gemini
    const memContext = await this.memoryRetriever.retrieveContext(trimmed);

    const geminiResult = await this.geminiClient.generateResponse({
      prompt: trimmed,
      memoryContext: memContext.formattedContext,
      isRouterEscalated: true,
      referenceTimeISO: options?.referenceTime?.toISOString(),
    });

    if (geminiResult.success && (geminiResult.text || geminiResult.proposalPlan)) {
      const content = geminiResult.proposalPlan?.explanation || geminiResult.text || '';
      const assistantMessage = await this.messageRepo.create({
        conversation_id: conversation.id,
        role: 'assistant',
        content,
        route: 'gemini',
      });

      let proposal: LocalProposal | undefined;

      if (geminiResult.proposalPlan && geminiResult.proposalPlan.sessions?.length > 0) {
        try {
          proposal = await this.proposalSvc.createScheduleProposal({
            conversationId: conversation.id,
            messageId: assistantMessage.id,
            title: geminiResult.proposalPlan.title,
            description: geminiResult.proposalPlan.title,
            sessions: geminiResult.proposalPlan.sessions.map((s) => ({
              title: s.title,
              scheduledAt: s.scheduled_at,
              durationMins: s.duration_minutes,
            })),
            referenceTime: options?.referenceTime,
          });
        } catch (err) {
          console.warn('[ChatPipelineService] Failed to stage schedule proposal:', err);
        }
      }

      return {
        userMessage,
        assistantMessage,
        route: 'gemini',
        proposal,
      };
    }

    // 6. Gemini Failure (e.g. missing API key, network error, timeout)
    const failureExplanation = `Unable to complete external reasoning: ${geminiResult.error ?? 'Unknown Gemini error.'}\n\nYour message is safely preserved in local history.`;

    const assistantMessage = await this.messageRepo.create({
      conversation_id: conversation.id,
      role: 'assistant',
      content: failureExplanation,
      route: 'gemini_error',
    });

    return {
      userMessage,
      assistantMessage,
      route: 'gemini_error',
    };
  }
}

export const chatPipelineService = new ChatPipelineService();
