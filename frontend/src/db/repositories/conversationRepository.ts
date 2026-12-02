import {
  ISQLiteDatabase,
  LocalConversation,
  CreateConversationInput,
  UpdateConversationInput,
  SyncMergeResult,
} from '../types';
import { generateId, getDatabase } from '../database';

export class ConversationRepository {
  constructor(private dbProvider?: () => Promise<ISQLiteDatabase>) {}

  private async getDb(): Promise<ISQLiteDatabase> {
    return this.dbProvider ? await this.dbProvider() : await getDatabase();
  }

  /**
   * Persists a new conversation.
   */
  async create(data: CreateConversationInput = {}): Promise<LocalConversation> {
    const db = await this.getDb();
    const id = data.id?.trim() || generateId();
    const now = new Date().toISOString();
    const title = data.title ?? null;
    const metadata = data.metadata ?? null;

    await db.runAsync(
      `INSERT INTO local_conversations (id, title, created_at, updated_at, metadata)
       VALUES (?, ?, ?, ?, ?)`,
      [id, title, now, now, metadata]
    );

    return {
      id,
      title,
      created_at: now,
      updated_at: now,
      metadata,
    };
  }

  /**
   * Retrieves a conversation by its unique ID.
   */
  async getById(id: string): Promise<LocalConversation | null> {
    if (!id || id.trim().length === 0) return null;
    const db = await this.getDb();
    const row = await db.getFirstAsync<LocalConversation>(
      `SELECT id, title, created_at, updated_at, metadata
       FROM local_conversations
       WHERE id = ?`,
      [id.trim()]
    );
    return row ?? null;
  }

  /**
   * Lists all conversations ordered by updated_at descending.
   */
  async list(): Promise<LocalConversation[]> {
    const db = await this.getDb();
    const rows = await db.getAllAsync<LocalConversation>(
      `SELECT id, title, created_at, updated_at, metadata
       FROM local_conversations
       ORDER BY updated_at DESC`
    );
    return rows;
  }

  /**
   * Updates an existing conversation's title and/or metadata.
   */
  async update(id: string, updates: UpdateConversationInput): Promise<LocalConversation | null> {
    if (!id || id.trim().length === 0) return null;
    const db = await this.getDb();
    const existing = await this.getById(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const newTitle = updates.title !== undefined ? updates.title : existing.title;
    const newMetadata = updates.metadata !== undefined ? updates.metadata : existing.metadata;

    await db.runAsync(
      `UPDATE local_conversations
       SET title = ?, metadata = ?, updated_at = ?
       WHERE id = ?`,
      [newTitle, newMetadata, now, id.trim()]
    );

    return {
      id: existing.id,
      title: newTitle,
      created_at: existing.created_at,
      updated_at: now,
      metadata: newMetadata,
    };
  }

  /**
   * Deletes a conversation and cascades to its messages via SQLite foreign keys.
   */
  async delete(id: string): Promise<boolean> {
    if (!id || id.trim().length === 0) return false;
    const db = await this.getDb();
    const result = await db.runAsync(
      `DELETE FROM local_conversations WHERE id = ?`,
      [id.trim()]
    );
    return (result.changes ?? 0) > 0;
  }

  /**
   * Idempotently merges a synced conversation using Last-Write-Wins (updated_at UTC).
   */
  async upsertFromSync(record: LocalConversation): Promise<SyncMergeResult<LocalConversation>> {
    const db = await this.getDb();
    const existing = await this.getById(record.id);

    if (!existing) {
      await db.runAsync(
        `INSERT INTO local_conversations (id, title, created_at, updated_at, metadata)
         VALUES (?, ?, ?, ?, ?)`,
        [record.id, record.title ?? null, record.created_at, record.updated_at, record.metadata ?? null]
      );
      return { applied: true, record: { ...record }, reason: 'inserted' };
    }

    const incomingTime = Date.parse(record.updated_at);
    const existingTime = Date.parse(existing.updated_at);
    if (isNaN(incomingTime) || incomingTime <= existingTime) {
      return { applied: false, record: existing, reason: 'ignored_stale' };
    }

    await db.runAsync(
      `UPDATE local_conversations
       SET title = ?, metadata = ?, updated_at = ?
       WHERE id = ?`,
      [record.title ?? null, record.metadata ?? null, record.updated_at, record.id]
    );
    return { applied: true, record: { ...record }, reason: 'updated' };
  }

  /**
   * Idempotently deletes a synced conversation if the deletion timestamp is not stale.
   */
  async deleteFromSync(id: string, updatedAt: string): Promise<SyncMergeResult<LocalConversation>> {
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
    await db.runAsync(`DELETE FROM local_conversations WHERE id = ?`, [id.trim()]);
    return { applied: true, record: null, reason: 'deleted' };
  }
}
