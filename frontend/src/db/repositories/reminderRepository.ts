import {
  ISQLiteDatabase,
  LocalReminder,
  CreateReminderInput,
  UpdateReminderInput,
  ReminderFilter,
  ReminderStatus,
  SyncMergeResult,
} from '../types';
import { generateId, getDatabase } from '../database';

const VALID_STATUSES: ReminderStatus[] = ['active', 'completed', 'cancelled', 'missed'];

/**
 * Service managing local reminder persistence, lifecycle status transitions,
 * timestamp normalization, duplicate prevention, and past-due policy evaluation.
 *
 * PAST-DUE REMINDER POLICY:
 * 1. An active reminder is considered past-due when its scheduled_at timestamp is <= current time.
 * 2. If the application is offline, shut down, or killed by the OS, past-due reminders MUST NOT
 *    trigger retroactive loud alerts when the app wakes up.
 * 3. Instead, past-due active reminders can be evaluated via `getPastDueReminders()` and
 *    transitioned to 'missed' status via `markPastDueAsMissed()`.
 * 4. Inactive reminders ('completed', 'cancelled', 'missed') are NEVER returned by `getActiveReminders()`.
 */
export class ReminderRepository {
  constructor(private dbProvider?: () => Promise<ISQLiteDatabase>) {}

  private async getDb(): Promise<ISQLiteDatabase> {
    return this.dbProvider ? await this.dbProvider() : await getDatabase();
  }

  /**
   * Helper to check whether a reminder is past-due relative to a reference time.
   */
  public static isPastDue(
    reminder: { scheduled_at: string },
    referenceTime: Date = new Date()
  ): boolean {
    const scheduledTime = new Date(reminder.scheduled_at).getTime();
    return !isNaN(scheduledTime) && scheduledTime <= referenceTime.getTime();
  }

  /**
   * Persists a new local reminder record with a stable application-level ID.
   *
   * Validates:
   * - Title must be a non-empty string.
   * - Scheduled_at must be a valid ISO-8601 timestamp string (normalized to UTC ISO).
   * - Status must be one of 'active', 'completed', 'cancelled', 'missed'.
   * - Stable ID uniqueness: rejects duplicate creation if the ID already exists.
   */
  async create(data: CreateReminderInput): Promise<LocalReminder> {
    if (!data.title || typeof data.title !== 'string' || data.title.trim().length === 0) {
      throw new Error('Reminder title must be a non-empty string');
    }

    if (!data.scheduled_at || isNaN(Date.parse(data.scheduled_at))) {
      throw new Error(`Invalid scheduled_at timestamp: '${data.scheduled_at}'. Must be a valid ISO-8601 string.`);
    }

    const status: ReminderStatus = data.status ?? 'active';
    if (!VALID_STATUSES.includes(status)) {
      throw new Error(`Invalid reminder status: '${status}'. Must be one of: ${VALID_STATUSES.join(', ')}`);
    }

    if (data.duration_mins !== undefined && data.duration_mins !== null) {
      if (
        typeof data.duration_mins !== 'number' ||
        !Number.isInteger(data.duration_mins) ||
        data.duration_mins <= 0
      ) {
        throw new Error(`Invalid duration_mins: '${data.duration_mins}'. Must be a positive integer or null.`);
      }
    }

    const db = await this.getDb();
    const id = data.id?.trim() || generateId();
    const now = new Date().toISOString();
    // Normalize scheduled_at to canonical UTC ISO string
    const normalizedScheduledAt = new Date(data.scheduled_at).toISOString();
    const body = data.body ?? null;
    const notificationId = data.notification_id ?? null;
    const deliveryMetadata = data.delivery_metadata ?? null;
    const durationMins =
      data.duration_mins !== undefined && data.duration_mins !== null ? data.duration_mins : null;

    // Duplicate ID protection: ensure ID does not already exist
    const existing = await this.getById(id);
    if (existing) {
      throw new Error(`Reminder with ID '${id}' already exists.`);
    }

    await db.runAsync(
      `INSERT INTO local_reminders (
        id, title, body, scheduled_at, status, created_at, updated_at, notification_id, delivery_metadata, duration_mins
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, data.title.trim(), body, normalizedScheduledAt, status, now, now, notificationId, deliveryMetadata, durationMins]
    );

    return {
      id,
      title: data.title.trim(),
      body,
      scheduled_at: normalizedScheduledAt,
      status,
      created_at: now,
      updated_at: now,
      notification_id: notificationId,
      delivery_metadata: deliveryMetadata,
      duration_mins: durationMins,
    };
  }

  /**
   * Retrieves a reminder by its stable application ID.
   */
  async getById(id: string): Promise<LocalReminder | null> {
    if (!id || id.trim().length === 0) return null;
    const db = await this.getDb();
    const row = await db.getFirstAsync<LocalReminder>(
      `SELECT id, title, body, scheduled_at, status, created_at, updated_at, notification_id, delivery_metadata, duration_mins
       FROM local_reminders
       WHERE id = ?`,
      [id.trim()]
    );
    if (!row) return null;
    return {
      ...row,
      duration_mins: row.duration_mins != null ? Number(row.duration_mins) : null,
    };
  }

  /**
   * Lists reminders, optionally filtered by status and schedule boundaries.
   * Results are ordered chronologically by scheduled_at ascending.
   */
  async list(filter?: ReminderFilter): Promise<LocalReminder[]> {
    const db = await this.getDb();
    const conditions: string[] = [];
    const params: any[] = [];

    if (filter?.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }

    if (filter?.scheduledBefore) {
      conditions.push('scheduled_at <= ?');
      params.push(new Date(filter.scheduledBefore).toISOString());
    }

    if (filter?.scheduledAfter) {
      conditions.push('scheduled_at >= ?');
      params.push(new Date(filter.scheduledAfter).toISOString());
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const query = `
      SELECT id, title, body, scheduled_at, status, created_at, updated_at, notification_id, delivery_metadata, duration_mins
      FROM local_reminders
      ${whereClause}
      ORDER BY scheduled_at ASC
    `;

    const rows = await db.getAllAsync<LocalReminder>(query, params);
    return rows.map((r) => ({
      ...r,
      duration_mins: r.duration_mins != null ? Number(r.duration_mins) : null,
    }));
  }

  /**
   * Queries currently active reminders ordered by scheduled_at ascending.
   * Inactive reminders ('completed', 'cancelled', 'missed') are excluded.
   */
  async getActiveReminders(): Promise<LocalReminder[]> {
    return await this.list({ status: 'active' });
  }

  /**
   * Evaluates active reminders that are past-due according to the reference cutoff time.
   */
  async getPastDueReminders(nowCutoff: string = new Date().toISOString()): Promise<LocalReminder[]> {
    const normalizedCutoff = new Date(nowCutoff).toISOString();
    return await this.list({
      status: 'active',
      scheduledBefore: normalizedCutoff,
    });
  }

  /**
   * Past-due policy implementation:
   * Transitions all active reminders whose scheduled_at is <= nowCutoff from 'active' to 'missed'.
   * Updates updated_at timestamp.
   * Returns the list of transitioned reminders.
   */
  async markPastDueAsMissed(nowCutoff: string = new Date().toISOString()): Promise<LocalReminder[]> {
    const pastDue = await this.getPastDueReminders(nowCutoff);
    if (pastDue.length === 0) {
      return [];
    }

    const updatedList: LocalReminder[] = [];
    for (const reminder of pastDue) {
      const updated = await this.markMissed(reminder.id);
      if (updated) {
        updatedList.push(updated);
      }
    }

    return updatedList;
  }

  /**
   * Updates an existing reminder record.
   * Preserves created_at, updates updated_at.
   */
  async update(id: string, updates: UpdateReminderInput): Promise<LocalReminder | null> {
    if (!id || id.trim().length === 0) return null;
    const db = await this.getDb();
    const existing = await this.getById(id);
    if (!existing) return null;

    if (updates.title !== undefined && (typeof updates.title !== 'string' || updates.title.trim().length === 0)) {
      throw new Error('Reminder title cannot be empty');
    }

    if (updates.scheduled_at !== undefined && isNaN(Date.parse(updates.scheduled_at))) {
      throw new Error(`Invalid scheduled_at timestamp: '${updates.scheduled_at}'`);
    }

    if (updates.status !== undefined && !VALID_STATUSES.includes(updates.status)) {
      throw new Error(`Invalid status: '${updates.status}'`);
    }

    if (updates.duration_mins !== undefined && updates.duration_mins !== null) {
      if (
        typeof updates.duration_mins !== 'number' ||
        !Number.isInteger(updates.duration_mins) ||
        updates.duration_mins <= 0
      ) {
        throw new Error(`Invalid duration_mins: '${updates.duration_mins}'. Must be a positive integer or null.`);
      }
    }

    const now = new Date().toISOString();
    const newTitle = updates.title !== undefined ? updates.title.trim() : existing.title;
    const newBody = updates.body !== undefined ? updates.body : existing.body;
    const newScheduledAt =
      updates.scheduled_at !== undefined
        ? new Date(updates.scheduled_at).toISOString()
        : existing.scheduled_at;
    const newStatus = updates.status !== undefined ? updates.status : existing.status;
    const newNotificationId =
      updates.notification_id !== undefined ? updates.notification_id : existing.notification_id;
    const newDeliveryMetadata =
      updates.delivery_metadata !== undefined ? updates.delivery_metadata : existing.delivery_metadata;
    const newDurationMins =
      updates.duration_mins !== undefined ? updates.duration_mins : existing.duration_mins;

    await db.runAsync(
      `UPDATE local_reminders
       SET title = ?, body = ?, scheduled_at = ?, status = ?, updated_at = ?, notification_id = ?, delivery_metadata = ?, duration_mins = ?
       WHERE id = ?`,
      [newTitle, newBody, newScheduledAt, newStatus, now, newNotificationId, newDeliveryMetadata, newDurationMins, id.trim()]
    );

    return {
      id: existing.id,
      title: newTitle,
      body: newBody,
      scheduled_at: newScheduledAt,
      status: newStatus,
      created_at: existing.created_at,
      updated_at: now,
      notification_id: newNotificationId,
      delivery_metadata: newDeliveryMetadata,
      duration_mins: newDurationMins,
    };
  }

  /**
   * Transitions a reminder to 'cancelled'.
   */
  async cancel(id: string): Promise<LocalReminder | null> {
    return await this.update(id, { status: 'cancelled' });
  }

  /**
   * Transitions a reminder to 'completed'.
   */
  async complete(id: string): Promise<LocalReminder | null> {
    return await this.update(id, { status: 'completed' });
  }

  /**
   * Transitions a reminder to 'missed'.
   */
  async markMissed(id: string): Promise<LocalReminder | null> {
    return await this.update(id, { status: 'missed' });
  }

  /**
   * Deletes a reminder permanently.
   */
  async delete(id: string): Promise<boolean> {
    if (!id || id.trim().length === 0) return false;
    const db = await this.getDb();
    const result = await db.runAsync(
      `DELETE FROM local_reminders WHERE id = ?`,
      [id.trim()]
    );
    return (result.changes ?? 0) > 0;
  }

  /**
   * Idempotently merges a synced reminder using Last-Write-Wins (updated_at UTC).
   */
  async upsertFromSync(record: LocalReminder): Promise<SyncMergeResult<LocalReminder>> {
    const db = await this.getDb();
    const existing = await this.getById(record.id);

    if (!existing) {
      await db.runAsync(
        `INSERT INTO local_reminders (
          id, title, body, scheduled_at, status, created_at, updated_at, notification_id, delivery_metadata, duration_mins
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.id,
          record.title,
          record.body ?? null,
          record.scheduled_at,
          record.status,
          record.created_at,
          record.updated_at,
          record.notification_id ?? null,
          record.delivery_metadata ?? null,
          record.duration_mins ?? null,
        ]
      );
      return { applied: true, record: { ...record }, reason: 'inserted' };
    }

    const incomingTime = Date.parse(record.updated_at);
    const existingTime = Date.parse(existing.updated_at);
    if (isNaN(incomingTime) || incomingTime <= existingTime) {
      return { applied: false, record: existing, reason: 'ignored_stale' };
    }

    await db.runAsync(
      `UPDATE local_reminders
       SET title = ?, body = ?, scheduled_at = ?, status = ?, updated_at = ?, notification_id = ?, delivery_metadata = ?, duration_mins = ?
       WHERE id = ?`,
      [
        record.title,
        record.body ?? null,
        record.scheduled_at,
        record.status,
        record.updated_at,
        record.notification_id ?? null,
        record.delivery_metadata ?? null,
        record.duration_mins ?? null,
        record.id,
      ]
    );
    return { applied: true, record: { ...record }, reason: 'updated' };
  }

  /**
   * Idempotently deletes a synced reminder if the deletion timestamp is not stale.
   */
  async deleteFromSync(id: string, updatedAt: string): Promise<SyncMergeResult<LocalReminder>> {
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
    await db.runAsync(`DELETE FROM local_reminders WHERE id = ?`, [id.trim()]);
    return { applied: true, record: null, reason: 'deleted' };
  }
}
