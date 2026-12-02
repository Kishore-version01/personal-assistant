import {
  ISQLiteDatabase,
  LocalMessage,
  CreateMessageInput,
  MessageRole,
  SyncMergeResult,
} from '../types';
import { generateId, getDatabase } from '../database';

const VALID_ROLES: MessageRole[] = ['user', 'assistant', 'system'];

export class MessageRepository {
  constructor(private dbProvider?: () => Promise<ISQLiteDatabase>) {}

  private async getDb(): Promise<ISQLiteDatabase> {
    return this.dbProvider ? await this.dbProvider() : await getDatabase();
  }

  /**
   * Persists a message within a conversation.
   */
  async create(data: CreateMessageInput): Promise<LocalMessage> {
    if (!data.conversation_id || data.conversation_id.trim().length === 0) {
      throw new Error('Message must have a valid conversation_id');
    }
    if (!VALID_ROLES.includes(data.role)) {
      throw new Error(`Invalid message role: '${data.role}'. Must be one of: ${VALID_ROLES.join(', ')}`);
    }
    if (typeof data.content !== 'string' || data.content.trim().length === 0) {
      throw new Error('Message content must be a non-empty string');
    }

    const db = await this.getDb();
    const id = data.id?.trim() || generateId();
    const now = new Date().toISOString();
    const route = data.route ?? null;

    await db.runAsync(
      `INSERT INTO local_messages (id, conversation_id, role, content, created_at, route)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, data.conversation_id.trim(), data.role, data.content, now, route]
    );

    return {
      id,
      conversation_id: data.conversation_id.trim(),
      role: data.role,
      content: data.content,
      created_at: now,
      route,
    };
  }

  /**
   * Retrieves a message by its ID.
   */
  async getById(id: string): Promise<LocalMessage | null> {
    if (!id || id.trim().length === 0) return null;
    const db = await this.getDb();
    const row = await db.getFirstAsync<LocalMessage>(
      `SELECT id, conversation_id, role, content, created_at, route
       FROM local_messages
       WHERE id = ?`,
      [id.trim()]
    );
    return row ?? null;
  }

  /**
   * Lists all messages for a conversation in chronological order (created_at ASC).
   */
  async listByConversation(conversationId: string): Promise<LocalMessage[]> {
    if (!conversationId || conversationId.trim().length === 0) return [];
    const db = await this.getDb();
    const rows = await db.getAllAsync<LocalMessage>(
      `SELECT id, conversation_id, role, content, created_at, route
       FROM local_messages
       WHERE conversation_id = ?
       ORDER BY created_at ASC`,
      [conversationId.trim()]
    );
    return rows;
  }

  /**
   * Deletes a message by its ID.
   */
  async delete(id: string): Promise<boolean> {
    if (!id || id.trim().length === 0) return false;
    const db = await this.getDb();
    const result = await db.runAsync(
      `DELETE FROM local_messages WHERE id = ?`,
      [id.trim()]
    );
    return (result.changes ?? 0) > 0;
  }

  /**
   * Idempotently inserts an append-only synced message (no-op if ID already exists).
   */
  async upsertFromSync(record: LocalMessage): Promise<SyncMergeResult<LocalMessage>> {
    const existing = await this.getById(record.id);
    if (existing) {
      return { applied: false, record: existing, reason: 'ignored_stale' };
    }

    const db = await this.getDb();
    await db.runAsync(
      `INSERT INTO local_messages (id, conversation_id, role, content, created_at, route)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.conversation_id,
        record.role,
        record.content,
        record.created_at,
        record.route ?? null,
      ]
    );
    return { applied: true, record: { ...record }, reason: 'inserted' };
  }
}
