/**
 * TypeScript types and domain contracts for local-first database persistence.
 */

export interface SQLiteRunResult {
  lastInsertRowId: number;
  changes: number;
}

/**
 * Common interface matching Expo's modern SQLiteDatabase APIs.
 * Enables abstraction for unit tests and future native encryption modules (e.g. SQLCipher).
 */
export interface ISQLiteDatabase {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, ...params: any[]): Promise<SQLiteRunResult>;
  getFirstAsync<T>(source: string, ...params: any[]): Promise<T | null>;
  getAllAsync<T>(source: string, ...params: any[]): Promise<T[]>;
  withTransactionAsync<T>(task: () => Promise<T>): Promise<T>;
  closeAsync?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// 1. Conversations
// ---------------------------------------------------------------------------

export interface LocalConversation {
  id: string;
  title: string | null;
  created_at: string; // ISO-8601 UTC
  updated_at: string; // ISO-8601 UTC
  metadata: string | null; // Optional JSON metadata
}

export interface CreateConversationInput {
  id?: string;
  title?: string | null;
  metadata?: string | null;
}

export interface UpdateConversationInput {
  title?: string | null;
  metadata?: string | null;
}

// ---------------------------------------------------------------------------
// 2. Messages
// ---------------------------------------------------------------------------

export type MessageRole = 'user' | 'assistant' | 'system';

export interface LocalMessage {
  id: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  created_at: string; // ISO-8601 UTC
  route: string | null; // Optional routing metadata (e.g. 'direct', 'planner')
}

export interface CreateMessageInput {
  id?: string;
  conversation_id: string;
  role: MessageRole;
  content: string;
  route?: string | null;
}

// ---------------------------------------------------------------------------
// 3. Memories
// ---------------------------------------------------------------------------

export interface LocalMemory {
  id: string;
  memory_type: string; // e.g. 'preference', 'fact', 'schedule'
  content: string;
  created_at: string; // ISO-8601 UTC
  updated_at: string; // ISO-8601 UTC
}

export interface CreateMemoryInput {
  id?: string;
  memory_type: string;
  content: string;
}

export interface UpdateMemoryInput {
  memory_type?: string;
  content?: string;
}

// ---------------------------------------------------------------------------
// 4. Reminders
// ---------------------------------------------------------------------------

export type ReminderStatus = 'active' | 'completed' | 'cancelled' | 'missed';

export interface LocalReminder {
  id: string; // Stable application-level identifier
  title: string;
  body: string | null;
  scheduled_at: string; // ISO-8601 UTC
  status: ReminderStatus;
  created_at: string; // ISO-8601 UTC
  updated_at: string; // ISO-8601 UTC
  notification_id: string | null; // OS notification identifier
  delivery_metadata: string | null; // JSON string for local delivery details
  duration_mins?: number | null; // Optional session duration in minutes (nullable)
}

export type Reminder = LocalReminder;

export interface CreateReminderInput {
  id?: string;
  title: string;
  body?: string | null;
  scheduled_at: string; // ISO-8601 UTC
  status?: ReminderStatus;
  notification_id?: string | null;
  delivery_metadata?: string | null;
  duration_mins?: number | null;
}

export interface UpdateReminderInput {
  title?: string;
  body?: string | null;
  scheduled_at?: string; // ISO-8601 UTC
  status?: ReminderStatus;
  notification_id?: string | null;
  delivery_metadata?: string | null;
  duration_mins?: number | null;
}

export interface ReminderFilter {
  status?: ReminderStatus;
  scheduledBefore?: string; // ISO-8601 UTC
  scheduledAfter?: string; // ISO-8601 UTC
}

// ---------------------------------------------------------------------------
// 5. Proposals (Phase 4.5)
// ---------------------------------------------------------------------------

export type ProposalStatus =
  | 'draft'
  | 'pending_approval'
  | 'approved'
  | 'executing'
  | 'executed'
  | 'rejected'
  | 'failed'
  | 'invalidated';

export type ProposalType = 'reminder' | 'schedule';
export type DeliveryMethod = 'local' | 'cloud';
export type FeasibilityStatus = 'feasible' | 'infeasible' | 'partial';
export type ProposalExecutionStatus =
  | 'none'
  | 'pending'
  | 'success'
  | 'partial_failure'
  | 'failed'
  | 'deferred_to_phase_4_6';

export interface ProposedActionItem {
  id: string; // Stable action identifier
  action_type: 'create_reminder' | 'create_scheduled_session';
  title: string;
  scheduled_at: string; // ISO-8601 UTC
  duration_mins?: number;
  delivery_method: DeliveryMethod;
  recipient?: string | null;
}

export interface LocalProposal {
  id: string; // Stable proposal identifier (UUID)
  conversation_id: string;
  message_id: string | null;
  proposal_type: ProposalType;
  title: string;
  description: string;
  proposed_actions: string; // JSON-serialized ProposedActionItem[]
  delivery_method: DeliveryMethod;
  feasibility_status: FeasibilityStatus;
  warnings: string | null; // JSON-serialized string[] or null
  status: ProposalStatus;
  version: number;
  created_at: string; // ISO-8601 UTC
  updated_at: string; // ISO-8601 UTC
  approval_timestamp: string | null;
  execution_status: ProposalExecutionStatus;
  execution_result: string | null; // Safe diagnostic or result JSON string
}

export interface CreateProposalInput {
  id?: string;
  conversation_id: string;
  message_id?: string | null;
  proposal_type: ProposalType;
  title: string;
  description: string;
  proposed_actions: ProposedActionItem[];
  delivery_method?: DeliveryMethod;
  feasibility_status?: FeasibilityStatus;
  warnings?: string[] | null;
  status?: ProposalStatus;
  version?: number;
}

export interface UpdateProposalInput {
  message_id?: string | null;
  title?: string;
  description?: string;
  proposed_actions?: ProposedActionItem[];
  delivery_method?: DeliveryMethod;
  feasibility_status?: FeasibilityStatus;
  warnings?: string[] | null;
  status?: ProposalStatus;
  version?: number;
  approval_timestamp?: string | null;
  execution_status?: ProposalExecutionStatus;
  execution_result?: string | null;
}

// ---------------------------------------------------------------------------
// 6. Cross-Device Sync Merge Contracts (Phase 5.2)
// ---------------------------------------------------------------------------

export interface SyncMergeResult<T> {
  applied: boolean;
  record: T | null;
  reason: 'inserted' | 'updated' | 'deleted' | 'ignored_stale';
}

