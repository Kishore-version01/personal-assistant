import {
  ISQLiteDatabase,
  LocalProposal,
  CreateProposalInput,
  UpdateProposalInput,
  ProposalStatus,
  ProposalType,
  DeliveryMethod,
  FeasibilityStatus,
  ProposalExecutionStatus,
  ProposedActionItem,
  SyncMergeResult,
} from '../types';
import { generateId, getDatabase } from '../database';

const VALID_STATUSES: ProposalStatus[] = [
  'draft',
  'pending_approval',
  'approved',
  'executing',
  'executed',
  'rejected',
  'failed',
  'invalidated',
];

const VALID_PROPOSAL_TYPES: ProposalType[] = ['reminder', 'schedule'];
const VALID_DELIVERY_METHODS: DeliveryMethod[] = ['local', 'cloud'];
const VALID_FEASIBILITY_STATUSES: FeasibilityStatus[] = ['feasible', 'infeasible', 'partial'];
const VALID_EXECUTION_STATUSES: ProposalExecutionStatus[] = [
  'none',
  'pending',
  'success',
  'partial_failure',
  'failed',
  'deferred_to_phase_4_6',
];

/**
 * Valid state transitions for the proposal lifecycle:
 * - draft -> pending_approval
 * - pending_approval -> approved | rejected | invalidated
 * - approved -> executing | invalidated | pending_approval (on edit)
 * - executing -> executed | failed
 * - failed -> executing (recovery retry) | invalidated
 */
const PERMITTED_TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  draft: ['pending_approval', 'invalidated'],
  pending_approval: ['approved', 'rejected', 'invalidated'],
  approved: ['executing', 'invalidated', 'pending_approval'],
  executing: ['executed', 'failed'],
  executed: [], // Terminal
  rejected: [], // Terminal
  invalidated: [], // Terminal
  failed: ['executing', 'invalidated'], // Retry or invalidate
};

export class ProposalRepository {
  constructor(private dbProvider?: () => Promise<ISQLiteDatabase>) {}

  private async getDb(): Promise<ISQLiteDatabase> {
    return this.dbProvider ? await this.dbProvider() : await getDatabase();
  }

  /**
   * Validates and persists a new proposal.
   */
  async create(data: CreateProposalInput): Promise<LocalProposal> {
    if (!data.conversation_id || typeof data.conversation_id !== 'string') {
      throw new Error('Proposal must have a valid conversation_id');
    }

    if (!data.title || typeof data.title !== 'string' || data.title.trim().length === 0) {
      throw new Error('Proposal title must be a non-empty string');
    }

    if (!data.description || typeof data.description !== 'string' || data.description.trim().length === 0) {
      throw new Error('Proposal description must be a non-empty string');
    }

    if (!VALID_PROPOSAL_TYPES.includes(data.proposal_type)) {
      throw new Error(`Invalid proposal_type: '${data.proposal_type}'`);
    }

    if (!Array.isArray(data.proposed_actions) || data.proposed_actions.length === 0) {
      throw new Error('Proposal must contain at least one proposed action');
    }

    const deliveryMethod: DeliveryMethod = data.delivery_method ?? 'local';
    if (!VALID_DELIVERY_METHODS.includes(deliveryMethod)) {
      throw new Error(`Invalid delivery_method: '${deliveryMethod}'`);
    }

    const feasibilityStatus: FeasibilityStatus = data.feasibility_status ?? 'feasible';
    if (!VALID_FEASIBILITY_STATUSES.includes(feasibilityStatus)) {
      throw new Error(`Invalid feasibility_status: '${feasibilityStatus}'`);
    }

    const status: ProposalStatus = data.status ?? 'pending_approval';
    if (!VALID_STATUSES.includes(status)) {
      throw new Error(`Invalid proposal status: '${status}'`);
    }

    const id = data.id || generateId();
    const now = new Date().toISOString();
    const version = data.version ?? 1;
    const actionsJson = JSON.stringify(data.proposed_actions);
    const warningsJson = data.warnings ? JSON.stringify(data.warnings) : null;

    const db = await this.getDb();

    // Check unique ID
    const existing = await db.getFirstAsync<LocalProposal>(
      'SELECT id FROM local_proposals WHERE id = ?;',
      id
    );
    if (existing) {
      throw new Error(`Proposal with ID '${id}' already exists.`);
    }

    await db.runAsync(
      `INSERT INTO local_proposals (
        id, conversation_id, message_id, proposal_type, title, description,
        proposed_actions, delivery_method, feasibility_status, warnings,
        status, version, created_at, updated_at, approval_timestamp,
        execution_status, execution_result
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      id,
      data.conversation_id,
      data.message_id ?? null,
      data.proposal_type,
      data.title.trim(),
      data.description.trim(),
      actionsJson,
      deliveryMethod,
      feasibilityStatus,
      warningsJson,
      status,
      version,
      now,
      now,
      null,
      'none',
      null
    );

    return {
      id,
      conversation_id: data.conversation_id,
      message_id: data.message_id ?? null,
      proposal_type: data.proposal_type,
      title: data.title.trim(),
      description: data.description.trim(),
      proposed_actions: actionsJson,
      delivery_method: deliveryMethod,
      feasibility_status: feasibilityStatus,
      warnings: warningsJson,
      status,
      version,
      created_at: now,
      updated_at: now,
      approval_timestamp: null,
      execution_status: 'none',
      execution_result: null,
    };
  }

  /**
   * Retrieves a proposal by its stable identifier.
   */
  async getById(id: string): Promise<LocalProposal | null> {
    const db = await this.getDb();
    return await db.getFirstAsync<LocalProposal>(
      'SELECT * FROM local_proposals WHERE id = ?;',
      id
    );
  }

  /**
   * Lists all proposals for a given conversation.
   */
  async listByConversation(conversationId: string): Promise<LocalProposal[]> {
    const db = await this.getDb();
    return await db.getAllAsync<LocalProposal>(
      'SELECT * FROM local_proposals WHERE conversation_id = ? ORDER BY created_at ASC;',
      conversationId
    );
  }

  /**
   * Lists all pending approval proposals.
   */
  async listPending(conversationId?: string): Promise<LocalProposal[]> {
    const db = await this.getDb();
    if (conversationId) {
      return await db.getAllAsync<LocalProposal>(
        'SELECT * FROM local_proposals WHERE conversation_id = ? AND status = ? ORDER BY created_at ASC;',
        conversationId,
        'pending_approval'
      );
    }
    return await db.getAllAsync<LocalProposal>(
      'SELECT * FROM local_proposals WHERE status = ? ORDER BY created_at ASC;',
      'pending_approval'
    );
  }

  /**
   * Lists all proposals in executing status (used for startup crash recovery).
   */
  async listExecuting(): Promise<LocalProposal[]> {
    const db = await this.getDb();
    return await db.getAllAsync<LocalProposal>(
      "SELECT * FROM local_proposals WHERE status = ? ORDER BY created_at ASC;",
      'executing'
    );
  }

  /**
   * Updates proposal fields safely.
   */
  async update(id: string, data: UpdateProposalInput): Promise<LocalProposal | null> {
    const current = await this.getById(id);
    if (!current) {
      return null;
    }

    const updates: string[] = [];
    const params: any[] = [];

    if (data.title !== undefined) {
      if (!data.title || typeof data.title !== 'string' || data.title.trim().length === 0) {
        throw new Error('Title cannot be empty');
      }
      updates.push('title = ?');
      params.push(data.title.trim());
    }

    if (data.description !== undefined) {
      if (!data.description || typeof data.description !== 'string' || data.description.trim().length === 0) {
        throw new Error('Description cannot be empty');
      }
      updates.push('description = ?');
      params.push(data.description.trim());
    }

    if (data.proposed_actions !== undefined) {
      if (!Array.isArray(data.proposed_actions) || data.proposed_actions.length === 0) {
        throw new Error('Proposed actions cannot be empty');
      }
      updates.push('proposed_actions = ?');
      params.push(JSON.stringify(data.proposed_actions));
    }

    if (data.delivery_method !== undefined) {
      if (!VALID_DELIVERY_METHODS.includes(data.delivery_method)) {
        throw new Error(`Invalid delivery_method: '${data.delivery_method}'`);
      }
      updates.push('delivery_method = ?');
      params.push(data.delivery_method);
    }

    if (data.feasibility_status !== undefined) {
      if (!VALID_FEASIBILITY_STATUSES.includes(data.feasibility_status)) {
        throw new Error(`Invalid feasibility_status: '${data.feasibility_status}'`);
      }
      updates.push('feasibility_status = ?');
      params.push(data.feasibility_status);
    }

    if (data.message_id !== undefined) {
      updates.push('message_id = ?');
      params.push(data.message_id);
    }

    if (data.warnings !== undefined) {
      updates.push('warnings = ?');
      params.push(data.warnings ? JSON.stringify(data.warnings) : null);
    }

    if (data.status !== undefined) {
      if (!VALID_STATUSES.includes(data.status)) {
        throw new Error(`Invalid proposal status: '${data.status}'`);
      }
      updates.push('status = ?');
      params.push(data.status);
    }

    if (data.version !== undefined) {
      updates.push('version = ?');
      params.push(data.version);
    }

    if (data.approval_timestamp !== undefined) {
      updates.push('approval_timestamp = ?');
      params.push(data.approval_timestamp);
    }

    if (data.execution_status !== undefined) {
      if (!VALID_EXECUTION_STATUSES.includes(data.execution_status)) {
        throw new Error(`Invalid execution_status: '${data.execution_status}'`);
      }
      updates.push('execution_status = ?');
      params.push(data.execution_status);
    }

    if (data.execution_result !== undefined) {
      updates.push('execution_result = ?');
      params.push(data.execution_result);
    }

    const now = new Date().toISOString();
    updates.push('updated_at = ?');
    params.push(now);

    params.push(id);

    const db = await this.getDb();
    await db.runAsync(
      `UPDATE local_proposals SET ${updates.join(', ')} WHERE id = ?;`,
      ...params
    );

    return await this.getById(id);
  }

  /**
   * Atomically verifies the expected version and allowed transition before changing status.
   * Throws an error if:
   * 1. Proposal is not found.
   * 2. Current version does not match expectedVersion (prevents stale approvals).
   * 3. Current status is not in allowed fromStatus list.
   * 4. Target transition is not legally permitted by the state machine.
   */
  /**
   * Atomically verifies the expected version and allowed transition in SQL before changing status.
   * Throws an error if:
   * 1. Proposal is not found.
   * 2. Current version does not match expectedVersion (prevents stale approvals/executions).
   * 3. Current status is not in allowed fromStatus list.
   * 4. Target transition is not legally permitted by the state machine.
   * 5. Another concurrent operation claimed the transition first (0 rows affected).
   */
  async transitionStatus(
    id: string,
    fromStatus: ProposalStatus | ProposalStatus[],
    toStatus: ProposalStatus,
    expectedVersion?: number,
    additionalUpdates?: Partial<LocalProposal>
  ): Promise<LocalProposal> {
    const allowedFrom = Array.isArray(fromStatus) ? fromStatus : [fromStatus];

    // Pre-check permitted transitions according to state machine definition
    for (const st of allowedFrom) {
      const legalNext = PERMITTED_TRANSITIONS[st];
      if (!legalNext.includes(toStatus)) {
        throw new Error(
          `Illegal state transition from '${st}' to '${toStatus}'. Allowed transitions: [${legalNext.join(', ')}].`
        );
      }
    }

    const now = new Date().toISOString();
    const db = await this.getDb();

    const updates: string[] = ['status = ?', 'updated_at = ?'];
    const params: any[] = [toStatus, now];

    if (additionalUpdates) {
      if (additionalUpdates.approval_timestamp !== undefined) {
        updates.push('approval_timestamp = ?');
        params.push(additionalUpdates.approval_timestamp);
      }
      if (additionalUpdates.execution_status !== undefined) {
        updates.push('execution_status = ?');
        params.push(additionalUpdates.execution_status);
      }
      if (additionalUpdates.execution_result !== undefined) {
        updates.push('execution_result = ?');
        params.push(additionalUpdates.execution_result);
      }
      if (additionalUpdates.version !== undefined) {
        updates.push('version = ?');
        params.push(additionalUpdates.version);
      }
      if (additionalUpdates.message_id !== undefined) {
        updates.push('message_id = ?');
        params.push(additionalUpdates.message_id);
      }
    }

    // Atomic conditional WHERE clause:
    // Guarantees at database level that the row has matching ID, expected status, and expected version
    const whereConditions: string[] = ['id = ?'];
    const whereParams: any[] = [id];

    if (allowedFrom.length === 1) {
      whereConditions.push('status = ?');
      whereParams.push(allowedFrom[0]);
    } else {
      whereConditions.push(`status IN (${allowedFrom.map(() => '?').join(', ')})`);
      whereParams.push(...allowedFrom);
    }

    if (expectedVersion !== undefined) {
      whereConditions.push('version = ?');
      whereParams.push(expectedVersion);
    }

    const allParams = [...params, ...whereParams];
    const sql = `UPDATE local_proposals SET ${updates.join(', ')} WHERE ${whereConditions.join(' AND ')};`;

    const result = await db.runAsync(sql, ...allParams);

    if (result.changes === 0) {
      // Determine precise cause of conflict by inspecting the existing row
      const latest = await this.getById(id);
      if (!latest) {
        throw new Error(`Proposal '${id}' not found.`);
      }

      if (expectedVersion !== undefined && latest.version !== expectedVersion) {
        throw new Error(
          `Proposal version mismatch: proposal is at revision ${latest.version}, but action was requested for revision ${expectedVersion}. Fresh review and approval required.`
        );
      }

      if (!allowedFrom.includes(latest.status)) {
        throw new Error(
          `Cannot transition proposal '${id}' from '${latest.status}' to '${toStatus}'. Current status must be one of: [${allowedFrom.join(', ')}].`
        );
      }

      throw new Error(
        `Concurrent modification conflict: Proposal '${id}' state transition was rejected by database constraint.`
      );
    }

    const updated = await this.getById(id);
    if (!updated) {
      throw new Error(`Failed to retrieve updated proposal '${id}'.`);
    }

    return updated;
  }

  /**
   * Atomically edits a proposal while guarding against concurrent executions and edits.
   * Guarantees:
   * - Conditional UPDATE matches ID, expected version, and allowed statuses.
   * - Increments version to expectedVersion + 1.
   * - Invalidates prior approval and returns status to pending_approval.
   * - If an execution or conflicting edit claimed the proposal, changes === 0 and edit fails.
   */
  async atomicEdit(
    id: string,
    expectedVersion: number,
    allowedStatuses: ProposalStatus[],
    data: {
      title?: string;
      description?: string;
      proposed_actions?: ProposedActionItem[];
      delivery_method?: DeliveryMethod;
      feasibility_status?: FeasibilityStatus;
      warnings?: string[] | null;
    }
  ): Promise<LocalProposal> {
    const now = new Date().toISOString();
    const newVersion = expectedVersion + 1;

    const updates: string[] = [
      'version = ?',
      'status = ?',
      'approval_timestamp = ?',
      'execution_status = ?',
      'execution_result = ?',
      'updated_at = ?',
    ];
    const params: any[] = [
      newVersion,
      'pending_approval',
      null,
      'none',
      null,
      now,
    ];

    if (data.title !== undefined) {
      updates.push('title = ?');
      params.push(data.title.trim());
    }

    if (data.description !== undefined) {
      updates.push('description = ?');
      params.push(data.description.trim());
    }

    if (data.proposed_actions !== undefined) {
      updates.push('proposed_actions = ?');
      params.push(JSON.stringify(data.proposed_actions));
    }

    if (data.delivery_method !== undefined) {
      updates.push('delivery_method = ?');
      params.push(data.delivery_method);
    }

    if (data.feasibility_status !== undefined) {
      updates.push('feasibility_status = ?');
      params.push(data.feasibility_status);
    }

    if (data.warnings !== undefined) {
      updates.push('warnings = ?');
      params.push(data.warnings ? JSON.stringify(data.warnings) : null);
    }

    const whereConditions: string[] = ['id = ?', 'version = ?'];
    const whereParams: any[] = [id, expectedVersion];

    if (allowedStatuses.length === 1) {
      whereConditions.push('status = ?');
      whereParams.push(allowedStatuses[0]);
    } else {
      whereConditions.push(`status IN (${allowedStatuses.map(() => '?').join(', ')})`);
      whereParams.push(...allowedStatuses);
    }

    const db = await this.getDb();
    const sql = `UPDATE local_proposals SET ${updates.join(', ')} WHERE ${whereConditions.join(' AND ')};`;
    const result = await db.runAsync(sql, ...params, ...whereParams);

    if (result.changes === 0) {
      const latest = await this.getById(id);
      if (!latest) {
        throw new Error(`Proposal '${id}' not found.`);
      }

      if (latest.version !== expectedVersion) {
        throw new Error(
          `Version conflict: Proposal is currently at revision ${latest.version}, cannot edit based on revision ${expectedVersion}. Please review the latest proposal.`
        );
      }

      if (!allowedStatuses.includes(latest.status)) {
        throw new Error(
          `Cannot edit proposal in state '${latest.status}'. Must be pending_approval or approved.`
        );
      }

      throw new Error(`Concurrent modification conflict: Failed to edit proposal '${id}'.`);
    }

    const updated = await this.getById(id);
    if (!updated) {
      throw new Error(`Failed to retrieve edited proposal '${id}'.`);
    }

    return updated;
  }

  /**
   * Deletes a proposal record permanently.
   */
  async delete(id: string): Promise<boolean> {
    const db = await this.getDb();
    const result = await db.runAsync('DELETE FROM local_proposals WHERE id = ?;', id);
    return result.changes > 0;
  }

  /**
   * Idempotently merges a synced proposal using Last-Write-Wins (updated_at UTC)
   * with monotonic version tie-breaking.
   */
  async upsertFromSync(record: LocalProposal): Promise<SyncMergeResult<LocalProposal>> {
    const db = await this.getDb();
    const existing = await this.getById(record.id);

    if (!existing) {
      await db.runAsync(
        `INSERT INTO local_proposals (
          id, conversation_id, message_id, proposal_type, title, description,
          proposed_actions, delivery_method, feasibility_status, warnings,
          status, version, created_at, updated_at, approval_timestamp,
          execution_status, execution_result
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.id,
          record.conversation_id,
          record.message_id ?? null,
          record.proposal_type,
          record.title,
          record.description,
          record.proposed_actions,
          record.delivery_method,
          record.feasibility_status,
          record.warnings ?? null,
          record.status,
          record.version,
          record.created_at,
          record.updated_at,
          record.approval_timestamp ?? null,
          record.execution_status,
          record.execution_result ?? null,
        ]
      );
      return { applied: true, record: { ...record }, reason: 'inserted' };
    }

    const incomingTime = Date.parse(record.updated_at);
    const existingTime = Date.parse(existing.updated_at);
    const shouldApply =
      !isNaN(incomingTime) &&
      (incomingTime > existingTime ||
        (incomingTime === existingTime && record.version > existing.version));

    if (!shouldApply) {
      return { applied: false, record: existing, reason: 'ignored_stale' };
    }

    await db.runAsync(
      `UPDATE local_proposals
       SET title = ?, description = ?, proposed_actions = ?, delivery_method = ?,
           feasibility_status = ?, warnings = ?, status = ?, version = ?,
           updated_at = ?, approval_timestamp = ?, execution_status = ?, execution_result = ?
       WHERE id = ?`,
      [
        record.title,
        record.description,
        record.proposed_actions,
        record.delivery_method,
        record.feasibility_status,
        record.warnings ?? null,
        record.status,
        record.version,
        record.updated_at,
        record.approval_timestamp ?? null,
        record.execution_status,
        record.execution_result ?? null,
        record.id,
      ]
    );
    return { applied: true, record: { ...record }, reason: 'updated' };
  }

  /**
   * Idempotently deletes a synced proposal if the deletion timestamp is not stale.
   */
  async deleteFromSync(id: string, updatedAt: string): Promise<SyncMergeResult<LocalProposal>> {
    const existing = await this.getById(id);
    if (!existing) {
      return { applied: false, record: null, reason: 'ignored_stale' };
    }

    const incomingTime = Date.parse(updatedAt);
    const existingTime = Date.parse(existing.updated_at);
    if (isNaN(incomingTime) || incomingTime < existingTime) {
      return { applied: false, record: existing, reason: 'ignored_stale' };
    }

    const db = await this.getDb();
    await db.runAsync('DELETE FROM local_proposals WHERE id = ?', [id.trim()]);
    return { applied: true, record: null, reason: 'deleted' };
  }
}
