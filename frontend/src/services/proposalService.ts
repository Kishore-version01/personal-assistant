import {
  LocalProposal,
  ProposalRepository,
  ProposedActionItem,
  DeliveryMethod,
  FeasibilityStatus,
} from '../db';
import { generateId } from '../db/database';

export interface CreateReminderProposalParams {
  conversationId: string;
  messageId?: string;
  title: string;
  scheduledAt: Date | string;
  deliveryMethod?: DeliveryMethod;
  referenceTime?: Date;
}

export interface CreateScheduleProposalParams {
  conversationId: string;
  messageId?: string;
  title: string;
  description: string;
  sessions: Array<{
    title: string;
    scheduledAt: Date | string;
    durationMins: number;
    deliveryMethod?: DeliveryMethod;
  }>;
  deliveryMethod?: DeliveryMethod;
  warnings?: string[];
  referenceTime?: Date;
}

export interface EditProposalEdits {
  title?: string;
  scheduledAt?: string; // ISO-8601 UTC string
  durationMins?: number;
  deliveryMethod?: DeliveryMethod;
}

export class ProposalService {
  constructor(private proposalRepo: ProposalRepository = new ProposalRepository()) {}

  /**
   * Constructs and stages a local reminder proposal awaiting explicit human approval.
   * DOES NOT execute the reminder or schedule notifications.
   */
  async createReminderProposal(params: CreateReminderProposalParams): Promise<LocalProposal> {
    const trimmedTitle = params.title.trim();
    if (!trimmedTitle) {
      throw new Error('Reminder title cannot be empty.');
    }

    const scheduledDate =
      typeof params.scheduledAt === 'string'
        ? new Date(params.scheduledAt)
        : params.scheduledAt;

    if (isNaN(scheduledDate.getTime())) {
      throw new Error(`Invalid scheduled date: '${params.scheduledAt}'`);
    }

    const ref = params.referenceTime ?? new Date();
    const isPast = scheduledDate.getTime() <= ref.getTime();

    const feasibilityStatus: FeasibilityStatus = isPast ? 'partial' : 'feasible';
    const warnings: string[] = [];
    if (isPast) {
      warnings.push('The proposed time is already in the past. It will trigger immediately if approved.');
    }

    const deliveryMethod: DeliveryMethod = params.deliveryMethod ?? 'local';
    if (deliveryMethod === 'cloud') {
      warnings.push('Cloud delivery requested: Cloud synchronization and commit are scheduled for Phase 4.6.');
    }

    const actionItem: ProposedActionItem = {
      id: generateId(),
      action_type: 'create_reminder',
      title: trimmedTitle,
      scheduled_at: scheduledDate.toISOString(),
      delivery_method: deliveryMethod,
    };

    const description = `Schedule a ${deliveryMethod} reminder for "${trimmedTitle}" at ${scheduledDate.toLocaleString()}.`;

    return await this.proposalRepo.create({
      conversation_id: params.conversationId,
      message_id: params.messageId ?? null,
      proposal_type: 'reminder',
      title: `Reminder: ${trimmedTitle}`,
      description,
      proposed_actions: [actionItem],
      delivery_method: deliveryMethod,
      feasibility_status: feasibilityStatus,
      warnings: warnings.length > 0 ? warnings : null,
      status: 'pending_approval',
      version: 1,
    });
  }

  /**
   * Constructs and stages a multi-session schedule proposal awaiting human approval.
   * Respects feasibility invariants and trade-offs honestly.
   */
  async createScheduleProposal(params: CreateScheduleProposalParams): Promise<LocalProposal> {
    const trimmedTitle = params.title.trim();
    if (!trimmedTitle) {
      throw new Error('Schedule proposal title cannot be empty.');
    }

    if (!params.sessions || params.sessions.length === 0) {
      throw new Error('Schedule proposal must contain at least one session.');
    }

    const ref = params.referenceTime ?? new Date();
    const warnings = [...(params.warnings ?? [])];
    const proposedActions: ProposedActionItem[] = [];

    let hasPastSession = false;

    for (const sess of params.sessions) {
      const sessDate =
        typeof sess.scheduledAt === 'string'
          ? new Date(sess.scheduledAt)
          : sess.scheduledAt;

      if (isNaN(sessDate.getTime())) {
        throw new Error(`Invalid session scheduled date: '${sess.scheduledAt}'`);
      }

      if (sessDate.getTime() <= ref.getTime()) {
        hasPastSession = true;
      }

      const method: DeliveryMethod = sess.deliveryMethod ?? params.deliveryMethod ?? 'local';

      proposedActions.push({
        id: generateId(),
        action_type: 'create_scheduled_session',
        title: sess.title.trim(),
        scheduled_at: sessDate.toISOString(),
        duration_mins: sess.durationMins,
        delivery_method: method,
      });
    }

    if (hasPastSession) {
      warnings.push('One or more proposed sessions are scheduled in the past or immediately.');
    }

    const deliveryMethod: DeliveryMethod = params.deliveryMethod ?? 'local';
    if (deliveryMethod === 'cloud') {
      warnings.push('Cloud delivery requested: Cloud synchronization and commit are deferred to Phase 4.6.');
    }

    const feasibilityStatus: FeasibilityStatus = hasPastSession ? 'partial' : 'feasible';

    return await this.proposalRepo.create({
      conversation_id: params.conversationId,
      message_id: params.messageId ?? null,
      proposal_type: 'schedule',
      title: trimmedTitle,
      description: params.description.trim(),
      proposed_actions: proposedActions,
      delivery_method: deliveryMethod,
      feasibility_status: feasibilityStatus,
      warnings: warnings.length > 0 ? warnings : null,
      status: 'pending_approval',
      version: 1,
    });
  }

  /**
   * Rejects a pending proposal explicitly by user action.
   * Terminal state: cannot be executed after rejection.
   */
  async rejectProposal(proposalId: string, expectedVersion?: number): Promise<LocalProposal> {
    return await this.proposalRepo.transitionStatus(
      proposalId,
      'pending_approval',
      'rejected',
      expectedVersion
    );
  }

  /**
   * Invalidates a proposal (e.g. superseded, expired, or cancelled).
   */
  async invalidateProposal(proposalId: string, expectedVersion?: number): Promise<LocalProposal> {
    return await this.proposalRepo.transitionStatus(
      proposalId,
      ['draft', 'pending_approval', 'approved', 'failed'],
      'invalidated',
      expectedVersion
    );
  }

  /**
   * Edits safe fields of a proposal:
   * - Increments the proposal version (v1 -> v2).
   * - Re-evaluates feasibility and warnings.
   * - Invalidates prior approval if previously approved.
   * - Sets status to 'pending_approval' requiring fresh human approval.
   */
  async editProposal(
    proposalId: string,
    currentVersion: number,
    edits: EditProposalEdits,
    referenceTime: Date = new Date()
  ): Promise<LocalProposal> {
    const current = await this.proposalRepo.getById(proposalId);
    if (!current) {
      throw new Error(`Proposal '${proposalId}' not found.`);
    }

    if (current.version !== currentVersion) {
      throw new Error(
        `Version conflict: Proposal is currently at revision ${current.version}, cannot edit based on revision ${currentVersion}. Please review the latest proposal.`
      );
    }

    if (current.status !== 'pending_approval' && current.status !== 'approved') {
      throw new Error(`Cannot edit proposal in state '${current.status}'. Must be pending_approval or approved.`);
    }

    let actions: ProposedActionItem[] = JSON.parse(current.proposed_actions);
    const newVersion = current.version + 1;
    let newTitle = current.title;
    let newDeliveryMethod = current.delivery_method;

    if (edits.deliveryMethod) {
      newDeliveryMethod = edits.deliveryMethod;
    }

    if (edits.title && edits.title.trim().length > 0) {
      newTitle = edits.title.trim();
      // Update action titles if single action
      if (actions.length === 1) {
        actions[0].title = edits.title.trim();
      }
    }

    if (edits.scheduledAt) {
      const parsed = new Date(edits.scheduledAt);
      if (isNaN(parsed.getTime())) {
        throw new Error(`Invalid scheduled date format: '${edits.scheduledAt}'`);
      }
      if (actions.length === 1) {
        actions[0].scheduled_at = parsed.toISOString();
      }
    }

    if (edits.durationMins !== undefined && edits.durationMins > 0) {
      if (actions.length === 1) {
        actions[0].duration_mins = edits.durationMins;
      }
    }

    // Update delivery method on actions
    actions = actions.map((a) => ({ ...a, delivery_method: newDeliveryMethod }));

    // Re-evaluate feasibility
    let isPast = false;
    for (const a of actions) {
      const d = new Date(a.scheduled_at);
      if (!isNaN(d.getTime()) && d.getTime() <= referenceTime.getTime()) {
        isPast = true;
      }
    }

    const feasibilityStatus: FeasibilityStatus = isPast ? 'partial' : 'feasible';
    const warnings: string[] = [];
    if (isPast) {
      warnings.push('The edited time is in the past. It will trigger immediately if approved.');
    }
    if (newDeliveryMethod === 'cloud') {
      warnings.push('Cloud delivery requested: Cloud synchronization and commit are deferred to Phase 4.6.');
    }

    // Atomically update proposal with new version, reset approval, and guard against execution races
    return await this.proposalRepo.atomicEdit(
      proposalId,
      currentVersion,
      ['pending_approval', 'approved'],
      {
        title: newTitle,
        delivery_method: newDeliveryMethod,
        feasibility_status: feasibilityStatus,
        warnings: warnings.length > 0 ? warnings : null,
        proposed_actions: actions,
      }
    );
  }
}

export const proposalService = new ProposalService();
