// Standard React Native & Expo module mocks for Node Jest
jest.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (obj: any) => obj.ios || obj.default },
}));

jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));

jest.mock('expo-device', () => ({
  isDevice: true,
}));

jest.mock('expo-constants', () => ({
  default: { executionEnvironment: 'standalone' },
  ExecutionEnvironment: { Standalone: 'standalone', StoreClient: 'storeClient' },
}));

jest.mock('expo-secure-store', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(true),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
  getItemAsync: jest.fn().mockResolvedValue(null),
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
}));

import {
  DatabaseManager,
  InMemorySQLiteDatabase,
  ReminderRepository,
  LocalReminder,
} from '../db';
import { runMigrations } from '../db/schema';
import {
  LocalNotificationScheduler,
  NotificationsModule,
} from '../services/localScheduler';
import { DeterministicRouter } from '../services/deterministicRouter';
import { ReminderReconciliationService } from '../services/reconciliation';
import { privacyPolicyService } from '../services/privacyPolicy';

describe('Phase 1 — Snooze and Reschedule Single Reminders', () => {
  let inMemoryDb: InMemorySQLiteDatabase;
  let reminderRepo: ReminderRepository;
  let scheduler: LocalNotificationScheduler;
  let mockNotifModule: any;
  let router: DeterministicRouter;
  let notifCounter = 100;

  // Fixed reference anchor for deterministic testing
  const nowAnchor = new Date('2026-10-10T12:00:00.000Z');

  beforeEach(async () => {
    jest.clearAllMocks();
    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    await runMigrations(inMemoryDb);
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);
    reminderRepo = new ReminderRepository(async () => inMemoryDb);

    notifCounter = 100;
    mockNotifModule = {
      getPermissionsAsync: jest.fn().mockResolvedValue({
        granted: true,
        status: 'granted',
        canAskAgain: true,
      }),
      requestPermissionsAsync: jest.fn().mockResolvedValue({
        granted: true,
        status: 'granted',
        canAskAgain: true,
      }),
      scheduleNotificationAsync: jest.fn().mockImplementation(async () => {
        notifCounter += 1;
        return `os-notif-${notifCounter}`;
      }),
      cancelScheduledNotificationAsync: jest.fn().mockResolvedValue(undefined),
      getAllScheduledNotificationsAsync: jest.fn().mockResolvedValue([]),
    };

    LocalNotificationScheduler.resetInstanceForTesting();
    scheduler = new LocalNotificationScheduler(reminderRepo);
    scheduler.setCustomNotificationsModule(mockNotifModule as NotificationsModule);

    router = new DeterministicRouter({
      reminderRepo,
      scheduler,
    });

    // Mock Date.now to nowAnchor timestamp for scheduler past-due checks
    jest.spyOn(Date, 'now').mockReturnValue(nowAnchor.getTime());
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await DatabaseManager.resetInstanceForTesting();
    LocalNotificationScheduler.resetInstanceForTesting();
  });

  // ---------------------------------------------------------------------------
  // 1. Snooze +15m
  // ---------------------------------------------------------------------------
  it('snoozes active reminder for +15 minutes', async () => {
    const origTime = new Date(nowAnchor.getTime() + 60 * 60 * 1000); // +1 hour
    const created = await reminderRepo.create({
      title: 'Review PR',
      scheduled_at: origTime.toISOString(),
      notification_id: 'os-notif-original-1',
    });

    const res = await router.routeAndExecute('snooze Review PR for 15 minutes', nowAnchor);

    expect(res.handled).toBe(true);
    expect(res.action).toBe('snooze_reminder');
    expect(res.response).toContain('Snoozed reminder: "Review PR" for 15 minutes');

    const updated = await reminderRepo.getById(created.id);
    expect(updated).not.toBeNull();
    const expectedTime = new Date(nowAnchor.getTime() + 15 * 60 * 1000);
    expect(new Date(updated!.scheduled_at).getTime()).toBe(expectedTime.getTime());
    expect(updated!.status).toBe('active');
    expect(updated!.notification_id).toBe('os-notif-101');

    // Verified old notification was cancelled
    expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledWith('os-notif-original-1');
    // Verified new notification was scheduled
    expect(mockNotifModule.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Review PR' }),
        trigger: expect.objectContaining({ date: expectedTime }),
      })
    );
  });

  // ---------------------------------------------------------------------------
  // 2. Reschedule to Absolute Time
  // ---------------------------------------------------------------------------
  it('reschedules reminder to a future clock time via parseTargetTime', async () => {
    const origTime = new Date(nowAnchor.getTime() + 30 * 60 * 1000);
    const created = await reminderRepo.create({
      title: 'Call Dentist',
      scheduled_at: origTime.toISOString(),
      notification_id: 'os-notif-original-2',
    });

    const res = await router.routeAndExecute('reschedule Call Dentist to 7 PM', nowAnchor);

    expect(res.handled).toBe(true);
    expect(res.action).toBe('reschedule_reminder');
    expect(res.response).toContain('Rescheduled reminder: "Call Dentist" to');

    const updated = await reminderRepo.getById(created.id);
    expect(updated).not.toBeNull();
    expect(new Date(updated!.scheduled_at).getTime()).toBeGreaterThan(nowAnchor.getTime());
    expect(updated!.notification_id).toBe('os-notif-101');
    expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledWith('os-notif-original-2');
  });

  // ---------------------------------------------------------------------------
  // 3. Past-Time Rejection (No State Change)
  // ---------------------------------------------------------------------------
  it('rejects reschedule to past time without changing database or OS notification', async () => {
    const origTime = new Date(nowAnchor.getTime() + 2 * 60 * 60 * 1000); // +2 hours
    const created = await reminderRepo.create({
      title: 'Submit Expense',
      scheduled_at: origTime.toISOString(),
      notification_id: 'os-notif-original-3',
    });

    // Attempt direct scheduler call with past date
    const pastDate = new Date(nowAnchor.getTime() - 10 * 60 * 1000);
    const result = await scheduler.rescheduleReminder(created.id, pastDate);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('Cannot reschedule to past time');
    }

    // Ensure database row remains unchanged
    const fetched = await reminderRepo.getById(created.id);
    expect(fetched!.scheduled_at).toBe(origTime.toISOString());
    expect(fetched!.notification_id).toBe('os-notif-original-3');

    // Ensure no new OS notification was scheduled and old was not cancelled
    expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(mockNotifModule.cancelScheduledNotificationAsync).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 4. Multiple Matches (No Change)
  // ---------------------------------------------------------------------------
  it('lists candidates and makes zero changes when multiple reminders match query', async () => {
    const t1 = new Date(nowAnchor.getTime() + 60 * 60 * 1000).toISOString();
    const t2 = new Date(nowAnchor.getTime() + 120 * 60 * 1000).toISOString();

    const r1 = await reminderRepo.create({ title: 'Study Chemistry', scheduled_at: t1, notification_id: 'n1' });
    const r2 = await reminderRepo.create({ title: 'Study Biology', scheduled_at: t2, notification_id: 'n2' });

    const res = await router.routeAndExecute('snooze Study for 10 mins', nowAnchor);

    expect(res.handled).toBe(true);
    expect(res.response).toContain('Multiple reminders match "Study":');
    expect(res.response).toContain('Study Chemistry');
    expect(res.response).toContain('Study Biology');

    // Both remain unchanged
    const f1 = await reminderRepo.getById(r1.id);
    const f2 = await reminderRepo.getById(r2.id);
    expect(f1!.scheduled_at).toBe(t1);
    expect(f2!.scheduled_at).toBe(t2);
    expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 5. No Match
  // ---------------------------------------------------------------------------
  it('returns clean message when no matching reminder exists', async () => {
    await reminderRepo.create({
      title: 'Groceries',
      scheduled_at: new Date(nowAnchor.getTime() + 60 * 1000).toISOString(),
    });

    const res = await router.routeAndExecute('reschedule NonExistent to 8 PM', nowAnchor);

    expect(res.handled).toBe(true);
    expect(res.response).toContain('No reminder found matching "NonExistent"');
    expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 6. Missed -> Active
  // ---------------------------------------------------------------------------
  it('snoozes a missed reminder and transitions it back to active', async () => {
    const pastTime = new Date(nowAnchor.getTime() - 60 * 60 * 1000).toISOString();
    const created = await reminderRepo.create({
      title: 'Missed Workout',
      scheduled_at: pastTime,
      status: 'missed',
      notification_id: null,
    });

    const res = await router.routeAndExecute('snooze Missed Workout for 30 minutes', nowAnchor);

    expect(res.handled).toBe(true);
    expect(res.response).toContain('Snoozed reminder: "Missed Workout" for 30 minutes');

    const updated = await reminderRepo.getById(created.id);
    expect(updated!.status).toBe('active');
    const expectedTime = new Date(nowAnchor.getTime() + 30 * 60 * 1000);
    expect(new Date(updated!.scheduled_at).getTime()).toBe(expectedTime.getTime());
    expect(updated!.notification_id).toBe('os-notif-101');
  });

  // ---------------------------------------------------------------------------
  // 7. Completed Status Rejected
  // ---------------------------------------------------------------------------
  it('strictly rejects rescheduling or snoozing completed reminders', async () => {
    const created = await reminderRepo.create({
      title: 'Daily Standup',
      scheduled_at: new Date(nowAnchor.getTime() - 30 * 60 * 1000).toISOString(),
      status: 'completed',
      notification_id: null,
    });

    const futureDate = new Date(nowAnchor.getTime() + 2 * 60 * 60 * 1000);
    const result = await scheduler.rescheduleReminder(created.id, futureDate);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('Cannot reschedule completed reminder');
    }

    const fetched = await reminderRepo.getById(created.id);
    expect(fetched!.status).toBe('completed');
  });

  // ---------------------------------------------------------------------------
  // 8. Cancelled Rejected
  // ---------------------------------------------------------------------------
  it('strictly rejects rescheduling or snoozing cancelled reminders', async () => {
    const created = await reminderRepo.create({
      title: 'Cancelled Meeting',
      scheduled_at: new Date(nowAnchor.getTime() + 60 * 60 * 1000).toISOString(),
      status: 'cancelled',
      notification_id: null,
    });

    const res = await router.routeAndExecute('reschedule Cancelled Meeting to 9 PM', nowAnchor);

    expect(res.handled).toBe(true);
    expect(res.response).toContain('because it is cancelled');

    const directRes = await scheduler.rescheduleReminder(
      created.id,
      new Date(nowAnchor.getTime() + 60 * 60 * 1000)
    );
    expect(directRes.success).toBe(false);
    if (!directRes.success) {
      expect(directRes.error).toContain('Cannot reschedule cancelled reminder');
    }
  });

  // ---------------------------------------------------------------------------
  // 9. OS Schedule Failure Keeps Old Notification & State
  // ---------------------------------------------------------------------------
  it('leaves original notification and database untouched if OS scheduling fails', async () => {
    const origTime = new Date(nowAnchor.getTime() + 60 * 60 * 1000);
    const created = await reminderRepo.create({
      title: 'Flight Checkin',
      scheduled_at: origTime.toISOString(),
      notification_id: 'os-notif-safe-orig',
    });

    mockNotifModule.scheduleNotificationAsync.mockRejectedValueOnce(new Error('OS native error'));

    const newTime = new Date(nowAnchor.getTime() + 120 * 60 * 1000);
    const result = await scheduler.rescheduleReminder(created.id, newTime);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('Native scheduling failed');
    }

    // DB record preserved
    const fetched = await reminderRepo.getById(created.id);
    expect(fetched!.scheduled_at).toBe(origTime.toISOString());
    expect(fetched!.notification_id).toBe('os-notif-safe-orig');

    // Old notification was NOT cancelled
    expect(mockNotifModule.cancelScheduledNotificationAsync).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // 10. SQLite Update Failure Rolls Back New Notification and Keeps Old State
  // ---------------------------------------------------------------------------
  it('rolls back newly created notification if SQLite update fails', async () => {
    const origTime = new Date(nowAnchor.getTime() + 60 * 60 * 1000);
    const created = await reminderRepo.create({
      title: 'Pay Bills',
      scheduled_at: origTime.toISOString(),
      notification_id: 'os-notif-existing-keep',
    });

    // Force DB update failure
    jest.spyOn(reminderRepo, 'update').mockRejectedValueOnce(new Error('Disk write error'));

    const newTime = new Date(nowAnchor.getTime() + 120 * 60 * 1000);
    const result = await scheduler.rescheduleReminder(created.id, newTime);

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('Failed to update database for rescheduled reminder');
    }

    // New notification 'os-notif-101' was scheduled, but then cancelled in rollback!
    expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledWith('os-notif-101');
    // Old notification 'os-notif-existing-keep' was NEVER cancelled!
    expect(mockNotifModule.cancelScheduledNotificationAsync).not.toHaveBeenCalledWith('os-notif-existing-keep');
  });

  // ---------------------------------------------------------------------------
  // 11. Notification ID Replaced Exactly Once
  // ---------------------------------------------------------------------------
  it('replaces old notification ID with new notification ID exactly once', async () => {
    const origTime = new Date(nowAnchor.getTime() + 30 * 60 * 1000);
    const created = await reminderRepo.create({
      title: 'Team Sync',
      scheduled_at: origTime.toISOString(),
      notification_id: 'old-notif-1',
    });

    const newTime = new Date(nowAnchor.getTime() + 60 * 60 * 1000);
    const result = await scheduler.rescheduleReminder(created.id, newTime);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.notificationId).toBe('os-notif-101');
    }

    const updated = await reminderRepo.getById(created.id);
    expect(updated!.notification_id).toBe('os-notif-101');
    expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledTimes(1);
    expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledWith('old-notif-1');
  });

  // ---------------------------------------------------------------------------
  // 12. Reconciliation Sees a Consistent State Afterwards
  // ---------------------------------------------------------------------------
  it('ensures reconciliation observes clean consistent state after reschedule', async () => {
    const origTime = new Date(nowAnchor.getTime() + 30 * 60 * 1000);
    const created = await reminderRepo.create({
      title: 'Meditation',
      scheduled_at: origTime.toISOString(),
      notification_id: 'initial-notif-id',
    });

    // Mock initial OS state with the initial notification
    mockNotifModule.getAllScheduledNotificationsAsync.mockResolvedValue([
      {
        identifier: 'initial-notif-id',
        content: { data: { reminderId: created.id, source: 'personal-ai-assistant' } },
      },
    ]);

    // Perform reschedule
    const newTime = new Date(nowAnchor.getTime() + 60 * 60 * 1000);
    const res = await scheduler.rescheduleReminder(created.id, newTime);
    expect(res.success).toBe(true);
    const newNotifId = (res as any).notificationId;

    // Update OS mock state to reflect that initial was cancelled and new was added
    mockNotifModule.getAllScheduledNotificationsAsync.mockResolvedValue([
      {
        identifier: newNotifId,
        content: { data: { reminderId: created.id, source: 'personal-ai-assistant' } },
      },
    ]);

    // Run reconciliation
    const reconService = new ReminderReconciliationService(reminderRepo, scheduler);
    const reconResult = await reconService.reconcile(nowAnchor);

    expect(reconResult.status).toBe('nothing_to_repair');
    expect(reconResult.retainedCount).toBe(1);
    expect(reconResult.restoredCount).toBe(0);
    expect(reconResult.failedCount).toBe(0);
    expect(reconResult.orphanedCancelledCount).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // 13. Zero Network Calls Under Strict Privacy
  // ---------------------------------------------------------------------------
  it('executes entirely on-device with zero network calls under Strict Privacy Mode', async () => {
    await privacyPolicyService.setStrictPrivacyMode(true);
    expect(await privacyPolicyService.isStrictPrivacyModeEnabled()).toBe(true);

    const fetchSpy = jest.fn();
    const originalFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = fetchSpy;

    try {
      const created = await reminderRepo.create({
        title: 'Private Journal',
        scheduled_at: new Date(nowAnchor.getTime() + 30 * 60 * 1000).toISOString(),
      });

      const res = await router.routeAndExecute('snooze Private Journal for 20 mins', nowAnchor);

      expect(res.handled).toBe(true);
      expect(res.route).toBe('deterministic');
      expect(res.response).toContain('Snoozed reminder: "Private Journal" for 20 mins');

      // No network requests
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });

  // ---------------------------------------------------------------------------
  // 14. Old Notification Cancel Failure & Reconciliation Repair
  // ---------------------------------------------------------------------------
  it('handles old-notification cancel failure post-DB update, and reconciliation repairs it to exactly one live notification', async () => {
    const origTime = new Date(nowAnchor.getTime() + 30 * 60 * 1000);
    const created = await reminderRepo.create({
      title: 'Doctor Appointment',
      scheduled_at: origTime.toISOString(),
      notification_id: 'old-notif-fail-cancel',
    });

    let osList = [
      {
        identifier: 'old-notif-fail-cancel',
        content: { data: { reminderId: created.id, source: 'personal-ai-assistant' } },
      },
    ];

    mockNotifModule.getAllScheduledNotificationsAsync.mockImplementation(async () => [...osList]);
    mockNotifModule.cancelScheduledNotificationAsync.mockImplementation(async (id: string) => {
      if (id === 'old-notif-fail-cancel') {
        throw new Error('OS cancel temporary failure');
      }
      osList = osList.filter((item) => item.identifier !== id);
    });

    mockNotifModule.scheduleNotificationAsync.mockImplementation(async (req: any) => {
      const newId = 'new-notif-repaired';
      osList.push({
        identifier: newId,
        content: req.content,
      });
      return newId;
    });

    const newTime = new Date(nowAnchor.getTime() + 60 * 60 * 1000);
    const result = await scheduler.rescheduleReminder(created.id, newTime);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.notificationId).toBe('new-notif-repaired');
    }
    const updated = await reminderRepo.getById(created.id);
    expect(updated?.notification_id).toBe('new-notif-repaired');

    // Currently two live notifications exist in OS (new and old)
    expect(osList.length).toBe(2);

    // Restore cancel capability for reconciliation to clean up
    mockNotifModule.cancelScheduledNotificationAsync.mockImplementation(async (id: string) => {
      osList = osList.filter((item) => item.identifier !== id);
    });

    const reconService = new ReminderReconciliationService(reminderRepo, scheduler);
    const reconResult = await reconService.reconcile(nowAnchor);

    expect(reconResult.retainedCount).toBe(1);
    expect(reconResult.cancelledObsoleteCount).toBe(1);
    expect(osList.length).toBe(1);
    expect(osList[0].identifier).toBe('new-notif-repaired');
  });

  // ---------------------------------------------------------------------------
  // 15. Snoozing Reminder Whose Old Notification Is No Longer Pending ("Not Found")
  // ---------------------------------------------------------------------------
  it('succeeds when snoozing a reminder whose old notification is no longer pending (cancel rejects as not found)', async () => {
    const origTime = new Date(nowAnchor.getTime() + 30 * 60 * 1000);
    const created = await reminderRepo.create({
      title: 'Water Plants',
      scheduled_at: origTime.toISOString(),
      notification_id: 'old-notif-not-found',
    });

    let osList: any[] = [];
    mockNotifModule.getAllScheduledNotificationsAsync.mockImplementation(async () => [...osList]);
    mockNotifModule.scheduleNotificationAsync.mockImplementation(async (req: any) => {
      const newId = 'new-notif-water';
      osList.push({
        identifier: newId,
        content: req.content,
      });
      return newId;
    });
    mockNotifModule.cancelScheduledNotificationAsync.mockImplementation(async (id: string) => {
      if (id === 'old-notif-not-found') {
        throw new Error('Notification not found in native store');
      }
      osList = osList.filter((item) => item.identifier !== id);
    });

    const res = await router.routeAndExecute('snooze Water Plants for 15 mins', nowAnchor);

    expect(res.handled).toBe(true);
    expect(res.response).toContain('Snoozed reminder: "Water Plants" for 15 mins');

    const updated = await reminderRepo.getById(created.id);
    expect(updated?.notification_id).toBe('new-notif-water');
    expect(osList.length).toBe(1);
    expect(osList[0].identifier).toBe('new-notif-water');
  });
});
