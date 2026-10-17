import { ReminderRepository } from '../db/repositories/reminderRepository';
import { LocalNotificationScheduler } from './localScheduler';
import { getRuntimeCapabilities } from '../config/capabilities';
import { schedulerLock, SchedulerLock, resetSchedulerLockForTesting } from './schedulerLock';

export interface ReconciliationResult {
  status:
    | 'completed'
    | 'nothing_to_repair'
    | 'permission_denied'
    | 'unsupported_environment'
    | 'database_failure'
    | 'enumeration_failure'
    | 'partial_failure';
  retainedCount: number;
  restoredCount: number;
  cancelledObsoleteCount: number;
  orphanedCancelledCount: number;
  pastDueSkippedCount: number;
  failedCount: number;
  error?: string;
}

/**
 * Service managing app-wake reconciliation between SQLite local_reminders
 * and OS-scheduled notifications.
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Single-Flight Concurrency: Concurrent calls await the same in-flight promise.
 * 2. Ownership Safety: Only notifications with metadata `source === 'personal-ai-assistant'`
 *    are considered for orphan cleanup. Unrelated notifications are strictly untouched.
 * 3. Expired Reminder Protection: Past-due reminders are NEVER scheduled as immediate alerts.
 * 4. Safe Degradation: If SQLite access fails or enumeration fails, state is preserved
 *    without speculative cancellations.
 * 5. Offline Resilience: Runs completely locally with zero network calls.
 */
export class ReminderReconciliationService {
  private static instance: ReminderReconciliationService | null = null;
  private inFlightPromise: Promise<ReconciliationResult> | null = null;

  constructor(
    private reminderRepo: ReminderRepository = new ReminderRepository(),
    private scheduler: LocalNotificationScheduler = LocalNotificationScheduler.getInstance(),
    private lock: SchedulerLock = schedulerLock
  ) {}

  public static getInstance(): ReminderReconciliationService {
    if (!ReminderReconciliationService.instance) {
      ReminderReconciliationService.instance = new ReminderReconciliationService();
    }
    return ReminderReconciliationService.instance;
  }

  public static resetInstanceForTesting(): void {
    ReminderReconciliationService.instance = null;
    resetSchedulerLockForTesting();
  }

  /**
   * Reconciles SQLite reminders with native OS scheduled notifications.
   * Concurrency-safe: simultaneous calls await the same in-flight execution.
   */
  public async reconcile(nowDate: Date = new Date()): Promise<ReconciliationResult> {
    if (this.inFlightPromise) {
      return await this.inFlightPromise;
    }

    this.inFlightPromise = this.lock
      .runWithLock(async () => {
        return await this.performReconciliation(nowDate);
      })
      .finally(() => {
        this.inFlightPromise = null;
      });

    return await this.inFlightPromise;
  }

  private async performReconciliation(nowDate: Date): Promise<ReconciliationResult> {
    const caps = getRuntimeCapabilities();
    if (!caps.supportsLocalNotifications) {
      return {
        status: 'unsupported_environment',
        retainedCount: 0,
        restoredCount: 0,
        cancelledObsoleteCount: 0,
        orphanedCancelledCount: 0,
        pastDueSkippedCount: 0,
        failedCount: 0,
        error:
          caps.localNotificationsUnsupportedReason ??
          'Local notifications are not supported in this environment.',
      };
    }

    const mod = this.scheduler.getNotificationsModuleInstance();
    if (!mod) {
      return {
        status: 'unsupported_environment',
        retainedCount: 0,
        restoredCount: 0,
        cancelledObsoleteCount: 0,
        orphanedCancelledCount: 0,
        pastDueSkippedCount: 0,
        failedCount: 0,
        error: 'Notification module is unavailable in this environment',
      };
    }

    // 1. Check permissions
    const perm = await this.scheduler.ensurePermissions();
    if (!perm.granted) {
      return {
        status: perm.status === 'unsupported_environment' ? 'unsupported_environment' : 'permission_denied',
        retainedCount: 0,
        restoredCount: 0,
        cancelledObsoleteCount: 0,
        orphanedCancelledCount: 0,
        pastDueSkippedCount: 0,
        failedCount: 0,
        error: 'Notification permission is denied or unavailable',
      };
    }

    // 2. Fetch all local reminders from SQLite
    let allReminders;
    try {
      allReminders = await this.reminderRepo.list();
    } catch (dbErr) {
      return {
        status: 'database_failure',
        retainedCount: 0,
        restoredCount: 0,
        cancelledObsoleteCount: 0,
        orphanedCancelledCount: 0,
        pastDueSkippedCount: 0,
        failedCount: 0,
        error: `Database access failed: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`,
      };
    }

    // 3. Enumerate OS scheduled notifications
    let scheduledRequests;
    try {
      scheduledRequests = await this.scheduler.getAllScheduledOsNotifications();
    } catch (enumErr) {
      return {
        status: 'enumeration_failure',
        retainedCount: 0,
        restoredCount: 0,
        cancelledObsoleteCount: 0,
        orphanedCancelledCount: 0,
        pastDueSkippedCount: 0,
        failedCount: 0,
        error: `Failed to enumerate OS notifications: ${enumErr instanceof Error ? enumErr.message : String(enumErr)}`,
      };
    }

    let retainedCount = 0;
    let restoredCount = 0;
    let cancelledObsoleteCount = 0;
    let orphanedCancelledCount = 0;
    let pastDueSkippedCount = 0;
    let failedCount = 0;

    // Index reminders by stable ID
    const reminderMap = new Map(allReminders.map((r) => [r.id, r]));

    // Map OS notifications by stable reminderId and identifier
    const osNotifByReminderId = new Map<string, any>();
    const osNotifByIdentifier = new Map<string, any>();

    for (const req of scheduledRequests) {
      osNotifByIdentifier.set(req.identifier, req);
      const reminderId = req.content?.data?.reminderId;
      if (typeof reminderId === 'string') {
        osNotifByReminderId.set(reminderId, req);
      }
    }

    const matchedOsIdentifiers = new Set<string>();

    // -------------------------------------------------------------------------
    // Phase 1: Reconcile active and inactive reminders from SQLite
    // -------------------------------------------------------------------------
    for (const reminder of allReminders) {
      // Find matching OS notification by reminder.notification_id or reminder.id
      const osReq =
        (reminder.notification_id ? osNotifByIdentifier.get(reminder.notification_id) : null) ||
        osNotifByReminderId.get(reminder.id);

      if (reminder.status === 'active') {
        if (osReq) {
          // Case A: Reminder and notification both exist
          matchedOsIdentifiers.add(osReq.identifier);
          retainedCount++;

          // Repair SQLite notification_id if out of sync
          if (reminder.notification_id !== osReq.identifier) {
            try {
              await this.reminderRepo.update(reminder.id, {
                notification_id: osReq.identifier,
              });
            } catch {
              failedCount++;
            }
          }
        } else {
          // Case B: Active reminder exists, notification is missing
          const scheduledTime = new Date(reminder.scheduled_at).getTime();
          if (isNaN(scheduledTime) || scheduledTime <= nowDate.getTime()) {
            // Case E: Past-due reminder
            pastDueSkippedCount++;
          } else {
            // Eligible for scheduling
            // If reminder had a stale notification_id that does not exist in the OS list, clear it first
            if (reminder.notification_id) {
              try {
                await this.reminderRepo.update(reminder.id, { notification_id: null });
              } catch {
                failedCount++;
                continue;
              }
            }

            const sched = this.scheduler as any;
            const scheduleResult =
              typeof sched.scheduleReminderUnlocked === 'function'
                ? await sched.scheduleReminderUnlocked(reminder.id)
                : await sched.scheduleReminder(reminder.id);
            if (scheduleResult.success) {
              restoredCount++;
              matchedOsIdentifiers.add(scheduleResult.notificationId);
            } else {
              failedCount++;
            }
          }
        }
      } else {
        // Case C: Cancelled or completed or missed reminder has an active OS notification
        if (osReq) {
          matchedOsIdentifiers.add(osReq.identifier);
          const cancelled = await this.scheduler.cancelOsNotification(osReq.identifier);
          if (cancelled) {
            cancelledObsoleteCount++;
            // Only clear notification_id in SQLite if OS cancellation succeeded
            if (reminder.notification_id) {
              try {
                await this.reminderRepo.update(reminder.id, { notification_id: null });
              } catch {
                failedCount++;
              }
            }
          } else {
            // OS cancellation failed: preserve notification_id in SQLite so subsequent reconciliations can retry
            failedCount++;
          }
        }
      }
    }

    // -------------------------------------------------------------------------
    // Phase 2: Case D — Orphaned application notifications
    // -------------------------------------------------------------------------
    for (const req of scheduledRequests) {
      if (matchedOsIdentifiers.has(req.identifier)) {
        continue;
      }

      // Check application ownership
      const isAppOwned = req.content?.data?.source === 'personal-ai-assistant';
      if (!isAppOwned) {
        // Unrelated notification belonging to another feature; leave untouched!
        continue;
      }

      const reminderId = req.content?.data?.reminderId;
      // If reminderId does not exist in SQLite, it is an orphan
      if (!reminderId || !reminderMap.has(reminderId)) {
        const cancelled = await this.scheduler.cancelOsNotification(req.identifier);
        if (cancelled) {
          orphanedCancelledCount++;
        } else {
          failedCount++;
        }
      } else {
        // App-owned notification for an existing reminder that was NOT matched as the reminder's live notification
        // (e.g. a stale duplicate notification after rescheduling or partial cancellation failure)
        const cancelled = await this.scheduler.cancelOsNotification(req.identifier);
        if (cancelled) {
          cancelledObsoleteCount++;
        } else {
          failedCount++;
        }
      }
    }

    const hasRepairs =
      restoredCount > 0 || cancelledObsoleteCount > 0 || orphanedCancelledCount > 0;

    let finalStatus: ReconciliationResult['status'] = 'completed';
    if (failedCount > 0) {
      finalStatus = 'partial_failure';
    } else if (!hasRepairs) {
      finalStatus = 'nothing_to_repair';
    }

    return {
      status: finalStatus,
      retainedCount,
      restoredCount,
      cancelledObsoleteCount,
      orphanedCancelledCount,
      pastDueSkippedCount,
      failedCount,
    };
  }
}

export const reminderReconciliationService = ReminderReconciliationService.getInstance();
