import { LocalReminder } from '../db/types';
import { ReminderRepository } from '../db/repositories/reminderRepository';
import { getNotificationsModule } from './notifications';
import { getRuntimeCapabilities } from '../config/capabilities';
import { schedulerLock, SchedulerLock, resetSchedulerLockForTesting } from './schedulerLock';

export type NotificationsModule = typeof import('expo-notifications');

export interface PermissionStatusResult {
  granted: boolean;
  status: 'granted' | 'denied' | 'undetermined' | 'unsupported_environment';
  canAskAgain: boolean;
}

export type ScheduleReminderResult =
  | { success: true; reminder: LocalReminder; notificationId: string }
  | {
      success: false;
      reminder?: LocalReminder;
      reason:
        | 'permission_denied'
        | 'unsupported_environment'
        | 'past_due'
        | 'inactive_reminder'
        | 'already_scheduled'
        | 'scheduling_failed'
        | 'not_found';
      error?: string;
    };

export type CancelReminderNotificationResult =
  | { success: true; reminder: LocalReminder }
  | { success: false; error: string };



/**
 * Service managing local OS notification scheduling for personal reminders.
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Mode A Local Delivery: Reminders are scheduled directly with the device's native OS.
 *    No cloud account, Supabase connection, Gemini API key, or internet connection is required.
 * 2. Decoupled Identifiers: The application-level stable reminder ID is kept independent of
 *    the OS-generated notification ID (which is stored in local_reminders.notification_id).
 * 3. Notification Metadata: The stable reminder ID is stored inside notification `data` payload
 *    ({ reminderId: reminder.id, source: 'personal-ai-assistant' }).
 * 4. Partial Failure Protection: If OS scheduling succeeds but writing notification_id to SQLite
 *    fails, the OS notification is immediately cancelled to prevent orphaned duplicate alerts.
 * 5. Past-Due Handling: Reminders scheduled in the past are never scheduled as immediate OS alerts.
 * 6. Non-Destructive Permissions: If permissions are denied, the reminder record is preserved safely.
 */
export class LocalNotificationScheduler {
  private static instance: LocalNotificationScheduler | null = null;
  private customNotificationsModule: NotificationsModule | null = null;
  private permissionRequestedOnce: boolean = false;

  constructor(
    private reminderRepo: ReminderRepository = new ReminderRepository(),
    private lock: SchedulerLock = schedulerLock
  ) {}

  public static getInstance(): LocalNotificationScheduler {
    if (!LocalNotificationScheduler.instance) {
      LocalNotificationScheduler.instance = new LocalNotificationScheduler();
    }
    return LocalNotificationScheduler.instance;
  }

  /**
   * Dependency injection hook for test doubles and mocks.
   */
  public setCustomNotificationsModule(mod: NotificationsModule | null): void {
    this.customNotificationsModule = mod;
  }

  /**
   * Resets singleton and state for test isolation.
   */
  public static resetInstanceForTesting(): void {
    LocalNotificationScheduler.instance = null;
    resetSchedulerLockForTesting();
  }

  public getNotificationsModuleInstance(): NotificationsModule | null {
    return this.getModule();
  }

  public async cancelOsNotification(osNotificationId: string): Promise<boolean> {
    const mod = this.getModule();
    if (!mod) return false;
    try {
      await mod.cancelScheduledNotificationAsync(osNotificationId);
      return true;
    } catch {
      return false;
    }
  }

  public async getAllScheduledOsNotifications(): Promise<any[]> {
    const mod = this.getModule();
    if (!mod || typeof mod.getAllScheduledNotificationsAsync !== 'function') return [];
    return await mod.getAllScheduledNotificationsAsync();
  }

  private getModule(): NotificationsModule | null {
    if (this.customNotificationsModule) {
      return this.customNotificationsModule;
    }
    return getNotificationsModule();
  }

  /**
   * Checks or requests local notification permissions from the OS.
   * Does not repeatedly prompt the user if they previously denied permission.
   */
  public async ensurePermissions(): Promise<PermissionStatusResult> {
    const caps = getRuntimeCapabilities();
    if (!caps.supportsLocalNotifications) {
      return {
        granted: false,
        status: 'unsupported_environment',
        canAskAgain: false,
      };
    }

    const mod = this.getModule();
    if (!mod) {
      return {
        granted: false,
        status: 'unsupported_environment',
        canAskAgain: false,
      };
    }

    try {
      const current = await mod.getPermissionsAsync();
      if (current.granted || current.status === 'granted') {
        return {
          granted: true,
          status: 'granted',
          canAskAgain: Boolean(current.canAskAgain),
        };
      }

      // If undetermined and we haven't asked yet, request once
      if (current.canAskAgain && !this.permissionRequestedOnce) {
        this.permissionRequestedOnce = true;
        const requested = await mod.requestPermissionsAsync();
        return {
          granted: requested.granted || requested.status === 'granted',
          status: requested.status as any,
          canAskAgain: Boolean(requested.canAskAgain),
        };
      }

      return {
        granted: false,
        status: current.status as any,
        canAskAgain: Boolean(current.canAskAgain),
      };
    } catch (err) {
      return {
        granted: false,
        status: 'denied',
        canAskAgain: false,
      };
    }
  }

  /**
   * Schedules a local OS notification for an active reminder.
   */
  public async scheduleReminder(reminderId: string): Promise<ScheduleReminderResult> {
    return await this.lock.runWithLock(() => this.scheduleReminderUnlocked(reminderId));
  }

  /**
   * Unlocked internal implementation for scheduleReminder.
   */
  public async scheduleReminderUnlocked(reminderId: string): Promise<ScheduleReminderResult> {
    if (!reminderId || reminderId.trim().length === 0) {
      return { success: false, reason: 'not_found', error: 'Reminder ID is required' };
    }

    // 1. Fetch reminder from local SQLite database
    const reminder = await this.reminderRepo.getById(reminderId.trim());
    if (!reminder) {
      return { success: false, reason: 'not_found', error: `Reminder '${reminderId}' not found` };
    }

    // 2. Reject scheduling for inactive reminders (completed, cancelled, missed)
    if (reminder.status !== 'active') {
      return {
        success: false,
        reminder,
        reason: 'inactive_reminder',
        error: `Cannot schedule inactive reminder with status: '${reminder.status}'`,
      };
    }

    // 3. Reject scheduling if already scheduled with an active notification_id
    if (reminder.notification_id && reminder.notification_id.trim().length > 0) {
      return {
        success: false,
        reminder,
        reason: 'already_scheduled',
        error: `Reminder is already scheduled with notification ID: '${reminder.notification_id}'`,
      };
    }

    // 4. Past-Due Policy: Expired reminders must NOT be scheduled as immediate alerts
    const scheduledTime = new Date(reminder.scheduled_at).getTime();
    if (isNaN(scheduledTime) || scheduledTime <= Date.now()) {
      return {
        success: false,
        reminder,
        reason: 'past_due',
        error: `Cannot schedule past-due reminder: scheduled at ${reminder.scheduled_at}`,
      };
    }

    // 5. Ensure notification permissions are granted
    const perm = await this.ensurePermissions();
    if (!perm.granted) {
      const caps = getRuntimeCapabilities();
      return {
        success: false,
        reminder,
        reason: perm.status === 'unsupported_environment' ? 'unsupported_environment' : 'permission_denied',
        error:
          perm.status === 'unsupported_environment'
            ? (caps.localNotificationsUnsupportedReason ?? 'Local notifications are not supported in this environment.')
            : 'Notification permission is denied by the user.',
      };
    }

    const mod = this.getModule();
    if (!mod) {
      return {
        success: false,
        reminder,
        reason: 'unsupported_environment',
        error: 'Notification module is unavailable in this environment',
      };
    }

    // 5b. Pre-scheduling duplicate check:
    // If SQLite notification_id was missing (e.g. app terminated before SQLite persistence),
    // enumerate scheduled notifications and match by stable reminderId metadata.
    // If a matching notification already exists, reuse it rather than creating a duplicate!
    let existingOsReq: any = null;
    try {
      const scheduledRequests = await this.getAllScheduledOsNotifications();
      for (const req of scheduledRequests) {
        if (
          req.content?.data?.reminderId === reminder.id &&
          req.content?.data?.source === 'personal-ai-assistant'
        ) {
          existingOsReq = req;
          break;
        }
      }
    } catch {
      // If the OS enumeration fails, outcome is uncertain. Do not speculate and risk duplicate alerts.
      return {
        success: false,
        reminder,
        reason: 'scheduling_failed',
        error: 'Uncertain OS notification state: unable to verify whether notification was already scheduled. Safe recovery path required.',
      };
    }

    if (existingOsReq) {
      const reusedId = existingOsReq.identifier;
      try {
        const updated = await this.reminderRepo.update(reminder.id, {
          notification_id: reusedId,
        });
        return {
          success: true,
          reminder: updated ?? reminder,
          notificationId: reusedId,
        };
      } catch (dbErr) {
        return {
          success: false,
          reminder,
          reason: 'scheduling_failed',
          error: `Existing OS notification found (${reusedId}) but failed to update SQLite: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`,
        };
      }
    }

    // 6. Schedule with native OS
    let osNotificationId: string;
    try {
      osNotificationId = await mod.scheduleNotificationAsync({
        content: {
          title: reminder.title,
          body: reminder.body ?? undefined,
          data: {
            reminderId: reminder.id,
            source: 'personal-ai-assistant',
          },
          sound: true,
        },
        trigger: {
          type: 'date' as any,
          date: new Date(reminder.scheduled_at),
        },
      });
    } catch (scheduleErr) {
      return {
        success: false,
        reminder,
        reason: 'scheduling_failed',
        error: `Native scheduling failed: ${scheduleErr instanceof Error ? scheduleErr.message : String(scheduleErr)}`,
      };
    }

    // 7. Persist returned notification_id to SQLite with PARTIAL-FAILURE RECOVERY
    try {
      const updated = await this.reminderRepo.update(reminder.id, {
        notification_id: osNotificationId,
      });

      if (!updated) {
        throw new Error('Database update returned null');
      }

      return {
        success: true,
        reminder: updated,
        notificationId: osNotificationId,
      };
    } catch (dbErr) {
      // PARTIAL FAILURE RECOVERY:
      // OS scheduling succeeded, but persisting the notification ID to SQLite failed.
      // Cancel the OS notification immediately to prevent an orphaned or duplicate alert!
      let rollbackSucceeded = false;
      try {
        await mod.cancelScheduledNotificationAsync(osNotificationId);
        rollbackSucceeded = true;
      } catch {
        // Rollback attempt failed
      }

      return {
        success: false,
        reminder,
        reason: 'scheduling_failed',
        error: rollbackSucceeded
          ? `Failed to persist notification ID to SQLite: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}. OS notification was rolled back.`
          : `CRITICAL: Failed to persist notification ID to SQLite AND OS notification rollback failed (${osNotificationId}). OS notification may still fire.`,
      };
    }
  }

  /**
   * Reschedules an existing reminder to a new target time.
   *
   * SAFETY INVARIANTS:
   * 1. Allowed statuses: 'active', 'missed', and 'completed' (restored to 'active').
   *    'cancelled' is strictly rejected.
   * 2. Past-due rejection: newScheduledAt must be strictly in the future.
   * 3. Atomicity and Rollback:
   *    - Schedules the new OS notification first. If native scheduling fails, the
   *      original reminder and original OS notification remain completely untouched.
   *    - Updates SQLite record with new time, status='active', and new notification_id.
   *    - If SQLite update fails, immediately rolls back by cancelling the new OS notification.
   *      The original reminder and original OS notification remain completely untouched.
   *    - Once SQLite update succeeds, cancels the old OS notification if one was active.
   * 4. Notification identity: Exactly replaces old notification with new notification.
   */
  public async rescheduleReminder(
    reminderId: string,
    newScheduledAt: Date
  ): Promise<ScheduleReminderResult> {
    return await this.lock.runWithLock(() =>
      this.rescheduleReminderUnlocked(reminderId, newScheduledAt)
    );
  }

  /**
   * Unlocked internal implementation for rescheduleReminder.
   */
  public async rescheduleReminderUnlocked(
    reminderId: string,
    newScheduledAt: Date
  ): Promise<ScheduleReminderResult> {
    if (!reminderId || reminderId.trim().length === 0) {
      return { success: false, reason: 'not_found', error: 'Reminder ID is required' };
    }

    // 1. Fetch reminder from SQLite
    const reminder = await this.reminderRepo.getById(reminderId.trim());
    if (!reminder) {
      return { success: false, reason: 'not_found', error: `Reminder '${reminderId}' not found` };
    }

    // 2. Reject cancelled and completed reminders
    if (reminder.status === 'cancelled') {
      return {
        success: false,
        reminder,
        reason: 'inactive_reminder',
        error: `Cannot reschedule cancelled reminder '${reminder.title}'. Please create a new reminder instead.`,
      };
    }

    if (reminder.status === 'completed') {
      return {
        success: false,
        reminder,
        reason: 'inactive_reminder',
        error: `Cannot reschedule completed reminder '${reminder.title}'. Please create a new reminder instead.`,
      };
    }

    if (reminder.status !== 'active' && reminder.status !== 'missed') {
      return {
        success: false,
        reminder,
        reason: 'inactive_reminder',
        error: `Cannot reschedule reminder '${reminder.title}' with status '${reminder.status}'. Only active and missed reminders can be rescheduled.`,
      };
    }

    // 3. Past-due validation: new time must be in the future
    const newTimestamp = newScheduledAt.getTime();
    if (isNaN(newTimestamp) || newTimestamp <= Date.now()) {
      return {
        success: false,
        reminder,
        reason: 'past_due',
        error: `Cannot reschedule to past time: ${newScheduledAt.toISOString()}`,
      };
    }

    // 4. Ensure notification permissions
    const perm = await this.ensurePermissions();
    if (!perm.granted) {
      const caps = getRuntimeCapabilities();
      return {
        success: false,
        reminder,
        reason: perm.status === 'unsupported_environment' ? 'unsupported_environment' : 'permission_denied',
        error:
          perm.status === 'unsupported_environment'
            ? (caps.localNotificationsUnsupportedReason ?? 'Local notifications are not supported in this environment.')
            : 'Notification permission is denied by the user.',
      };
    }

    const mod = this.getModule();
    if (!mod) {
      return {
        success: false,
        reminder,
        reason: 'unsupported_environment',
        error: 'Notification module is unavailable in this environment',
      };
    }

    // 5. Schedule new OS notification FIRST
    let newOsNotificationId: string;
    try {
      newOsNotificationId = await mod.scheduleNotificationAsync({
        content: {
          title: reminder.title,
          body: reminder.body ?? undefined,
          data: {
            reminderId: reminder.id,
            source: 'personal-ai-assistant',
          },
          sound: true,
        },
        trigger: {
          type: 'date' as any,
          date: newScheduledAt,
        },
      });
    } catch (scheduleErr) {
      // Native scheduling failed: original reminder and original notification intact
      return {
        success: false,
        reminder,
        reason: 'scheduling_failed',
        error: `Native scheduling failed: ${scheduleErr instanceof Error ? scheduleErr.message : String(scheduleErr)}`,
      };
    }

    // 6. Update SQLite record with rollback protection
    const oldNotificationId = reminder.notification_id;
    try {
      const updated = await this.reminderRepo.update(reminder.id, {
        scheduled_at: newScheduledAt.toISOString(),
        status: 'active',
        notification_id: newOsNotificationId,
      });

      if (!updated) {
        throw new Error('Database update returned null');
      }

      // 7. Success! Clean up old OS notification if present
      if (oldNotificationId && oldNotificationId !== newOsNotificationId) {
        try {
          await mod.cancelScheduledNotificationAsync(oldNotificationId);
        } catch {
          // If cancelling old notification fails, reconciliation will clean it up since DB now has newOsNotificationId
        }
      }

      return {
        success: true,
        reminder: updated,
        notificationId: newOsNotificationId,
      };
    } catch (dbErr) {
      // ROLLBACK: Cancel the newly scheduled OS notification!
      let rollbackSucceeded = false;
      try {
        await mod.cancelScheduledNotificationAsync(newOsNotificationId);
        rollbackSucceeded = true;
      } catch {
        // Rollback failed
      }

      return {
        success: false,
        reminder,
        reason: 'scheduling_failed',
        error: rollbackSucceeded
          ? `Failed to update database for rescheduled reminder: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}. Reverted new notification.`
          : `CRITICAL: Failed to update database AND new notification rollback failed (${newOsNotificationId}).`,
      };
    }
  }

  /**
   * Cancels a reminder and its pending OS notification.
   */
  public async cancelReminder(reminderId: string): Promise<CancelReminderNotificationResult> {
    return await this.lock.runWithLock(() => this.cancelReminderUnlocked(reminderId));
  }

  /**
   * Unlocked internal implementation for cancelReminder.
   */
  public async cancelReminderUnlocked(reminderId: string): Promise<CancelReminderNotificationResult> {
    if (!reminderId || reminderId.trim().length === 0) {
      return { success: false, error: 'Reminder ID is required' };
    }

    const reminder = await this.reminderRepo.getById(reminderId.trim());
    if (!reminder) {
      return { success: false, error: `Reminder '${reminderId}' not found` };
    }

    // Cancel pending OS notification if one was registered
    if (reminder.notification_id) {
      const mod = this.getModule();
      if (!mod) {
        return {
          success: false,
          error: 'Cannot cancel OS notification: notification module unavailable in this environment',
        };
      }
      try {
        await mod.cancelScheduledNotificationAsync(reminder.notification_id);
      } catch (osErr) {
        // CRITICAL INTEGRATION INVARIANT:
        // Any OS cancellation failure must NOT clear notification_id as if it succeeded!
        // Preserve state so later reconciliation can observe and retry cancellation.
        return {
          success: false,
          error: `Failed to cancel OS notification (${reminder.notification_id}): ${osErr instanceof Error ? osErr.message : String(osErr)}. Reminder state preserved for reconciliation.`,
        };
      }
    }

    // Transition SQLite reminder to cancelled and clear notification_id
    try {
      const updated = await this.reminderRepo.update(reminder.id, {
        status: 'cancelled',
        notification_id: null,
      });

      if (!updated) {
        return { success: false, error: 'Failed to update reminder in database' };
      }

      return { success: true, reminder: updated };
    } catch (dbErr) {
      return {
        success: false,
        error: `OS notification was cancelled, but failed to update reminder in database: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`,
      };
    }
  }

  /**
   * Completes a reminder and cancels its pending OS notification.
   */
  public async completeReminder(reminderId: string): Promise<CancelReminderNotificationResult> {
    return await this.lock.runWithLock(() => this.completeReminderUnlocked(reminderId));
  }

  /**
   * Unlocked internal implementation for completeReminder.
   */
  public async completeReminderUnlocked(reminderId: string): Promise<CancelReminderNotificationResult> {
    if (!reminderId || reminderId.trim().length === 0) {
      return { success: false, error: 'Reminder ID is required' };
    }

    const reminder = await this.reminderRepo.getById(reminderId.trim());
    if (!reminder) {
      return { success: false, error: `Reminder '${reminderId}' not found` };
    }

    // Cancel pending OS notification if one was registered
    if (reminder.notification_id) {
      const mod = this.getModule();
      if (!mod) {
        return {
          success: false,
          error: 'Cannot cancel OS notification: notification module unavailable in this environment',
        };
      }
      try {
        await mod.cancelScheduledNotificationAsync(reminder.notification_id);
      } catch (osErr) {
        return {
          success: false,
          error: `Failed to cancel OS notification (${reminder.notification_id}): ${osErr instanceof Error ? osErr.message : String(osErr)}. Reminder state preserved for reconciliation.`,
        };
      }
    }

    // Transition SQLite reminder to completed and clear notification_id
    try {
      const updated = await this.reminderRepo.update(reminder.id, {
        status: 'completed',
        notification_id: null,
      });

      if (!updated) {
        return { success: false, error: 'Failed to update reminder in database' };
      }

      return { success: true, reminder: updated };
    } catch (dbErr) {
      return {
        success: false,
        error: `OS notification was cancelled, but failed to update reminder in database: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`,
      };
    }
  }
}

export const localNotificationScheduler = LocalNotificationScheduler.getInstance();
