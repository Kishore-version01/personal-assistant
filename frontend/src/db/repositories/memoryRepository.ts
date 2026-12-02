import {
  ISQLiteDatabase,
  LocalMemory,
  CreateMemoryInput,
  UpdateMemoryInput,
  SyncMergeResult,
} from '../types';
import { generateId, getDatabase } from '../database';

export class MemoryRepository {
  constructor(private dbProvider?: () => Promise<ISQLiteDatabase>) {}

  private async getDb(): Promise<ISQLiteDatabase> {
    return this.dbProvider ? await this.dbProvider() : await getDatabase();
  }

  /**
   * Persists a local memory record.
   */
  async create(data: CreateMemoryInput): Promise<LocalMemory> {
    if (!data.memory_type || data.memory_type.trim().length === 0) {
      throw new Error('Memory must have a non-empty memory_type');
    }
    if (typeof data.content !== 'string' || data.content.trim().length === 0) {
      throw new Error('Memory content must be a non-empty string');
    }

    const db = await this.getDb();
    const id = data.id?.trim() || generateId();
    const now = new Date().toISOString();
    const memoryType = data.memory_type.trim();

    await db.runAsync(
      `INSERT INTO local_memories (id, memory_type, content, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [id, memoryType, data.content, now, now]
    );

    return {
      id,
      memory_type: memoryType,
      content: data.content,
      created_at: now,
      updated_at: now,
    };
  }

  /**
   * Retrieves a memory by ID.
   */
  async getById(id: string): Promise<LocalMemory | null> {
    if (!id || id.trim().length === 0) return null;
    const db = await this.getDb();
    const row = await db.getFirstAsync<LocalMemory>(
      `SELECT id, memory_type, content, created_at, updated_at
       FROM local_memories
       WHERE id = ?`,
      [id.trim()]
    );
    return row ?? null;
  }

  /**
   * Lists memories, optionally filtered by memory_type.
   */
  async list(memoryType?: string): Promise<LocalMemory[]> {
    const db = await this.getDb();
    if (memoryType && memoryType.trim().length > 0) {
      return await db.getAllAsync<LocalMemory>(
        `SELECT id, memory_type, content, created_at, updated_at
         FROM local_memories
         WHERE memory_type = ?
         ORDER BY updated_at DESC`,
        [memoryType.trim()]
      );
    }

    return await db.getAllAsync<LocalMemory>(
      `SELECT id, memory_type, content, created_at, updated_at
       FROM local_memories
       ORDER BY updated_at DESC`
    );
  }

  /**
   * Updates an existing memory's content or type.
   */
  async update(id: string, updates: UpdateMemoryInput): Promise<LocalMemory | null> {
    if (!id || id.trim().length === 0) return null;
    const db = await this.getDb();
    const existing = await this.getById(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    const newContent = updates.content !== undefined ? updates.content : existing.content;
    const newType = updates.memory_type !== undefined ? updates.memory_type.trim() : existing.memory_type;

    if (typeof newContent !== 'string' || newContent.trim().length === 0) {
      throw new Error('Memory content cannot be empty');
    }
    if (typeof newType !== 'string' || newType.length === 0) {
      throw new Error('Memory type cannot be empty');
    }

    await db.runAsync(
      `UPDATE local_memories
       SET memory_type = ?, content = ?, updated_at = ?
       WHERE id = ?`,
      [newType, newContent, now, id.trim()]
    );

    return {
      id: existing.id,
      memory_type: newType,
      content: newContent,
      created_at: existing.created_at,
      updated_at: now,
    };
  }

  /**
   * Deletes a memory by ID.
   */
  async delete(id: string): Promise<boolean> {
    if (!id || id.trim().length === 0) return false;
    const db = await this.getDb();
    const result = await db.runAsync(
      `DELETE FROM local_memories WHERE id = ?`,
      [id.trim()]
    );
    return (result.changes ?? 0) > 0;
  }

  /**
   * Idempotently merges a synced memory using Last-Write-Wins (updated_at UTC).
   */
  async upsertFromSync(record: LocalMemory): Promise<SyncMergeResult<LocalMemory>> {
    const db = await this.getDb();
    const existing = await this.getById(record.id);

    if (!existing) {
      await db.runAsync(
        `INSERT INTO local_memories (id, memory_type, content, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
        [record.id, record.memory_type, record.content, record.created_at, record.updated_at]
      );
      return { applied: true, record: { ...record }, reason: 'inserted' };
    }

    const incomingTime = Date.parse(record.updated_at);
    const existingTime = Date.parse(existing.updated_at);
    if (isNaN(incomingTime) || incomingTime <= existingTime) {
      return { applied: false, record: existing, reason: 'ignored_stale' };
    }

    await db.runAsync(
      `UPDATE local_memories
       SET memory_type = ?, content = ?, updated_at = ?
       WHERE id = ?`,
      [record.memory_type, record.content, record.updated_at, record.id]
    );
    return { applied: true, record: { ...record }, reason: 'updated' };
  }

  /**
   * Idempotently deletes a synced memory if the deletion timestamp is not stale.
   */
  async deleteFromSync(id: string, updatedAt: string): Promise<SyncMergeResult<LocalMemory>> {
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
    await db.runAsync(`DELETE FROM local_memories WHERE id = ?`, [id.trim()]);
    return { applied: true, record: null, reason: 'deleted' };
  }
}
