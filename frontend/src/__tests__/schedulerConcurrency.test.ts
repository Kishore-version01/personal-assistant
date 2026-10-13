// Mutable mock state
let mockPlatformOS = 'ios';
let mockIsRunningInExpoGo = false;

// Standard React Native & Expo module mocks for Node Jest
jest.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    select: jest.fn((obj: Record<string, unknown>) => obj[mockPlatformOS]),
  },
  AppState: {
    addEventListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

jest.mock('expo', () => ({
  isRunningInExpoGo: () => mockIsRunningInExpoGo,
}));

jest.mock('expo-device', () => ({
  isDevice: true,
}));

jest.mock('expo-constants', () => ({
  default: {
    appOwnership: 'standalone',
    executionEnvironment: 'standalone',
  },
  ExecutionEnvironment: {
    StoreClient: 'storeClient',
  },
}));

import {
  DatabaseManager,
  InMemorySQLiteDatabase,
  ReminderRepository,
} from '../db';
import {
  LocalNotificationScheduler,
  NotificationsModule,
} from '../services/localScheduler';
import {
  ReminderReconciliationService,
} from '../services/reconciliation';
import {
  schedulerLock,
  resetSchedulerLockForTesting,
} from '../services/schedulerLock';

function createControllablePromise<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Scheduler and Reconciliation Concurrency & Serialization', () => {
  let inMemoryDb: InMemorySQLiteDatabase;
  let reminderRepo: ReminderRepository;
  let scheduler: LocalNotificationScheduler;
  let reconciliationService: ReminderReconciliationService;
  let mockNotifModule: Partial<NotificationsModule>;
  let scheduledList: any[] = [];

  beforeEach(async () => {
    resetSchedulerLockForTesting();
    LocalNotificationScheduler.resetInstanceForTesting();
    ReminderReconciliationService.resetInstanceForTesting();

    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);
    reminderRepo = new ReminderRepository();

    scheduledList = [];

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
      scheduleNotificationAsync: jest.fn().mockImplementation(async (req) => {
        const id = 'os-id-' + Math.random().toString(36).substring(2, 9);
        scheduledList.push({
          identifier: id,
          content: req.content,
          trigger: req.trigger,
        });
        return id;
      }),
      cancelScheduledNotificationAsync: jest.fn().mockImplementation(async (id) => {
        // Native Expo behaviour: silent resolve even if id does not exist
        scheduledList = scheduledList.filter((item) => item.identifier !== id);
      }),
      getAllScheduledNotificationsAsync: jest.fn().mockImplementation(async () => {
        return [...scheduledList];
      }),
    };

    scheduler = new LocalNotificationScheduler(reminderRepo, schedulerLock);
    scheduler.setCustomNotificationsModule(mockNotifModule as NotificationsModule);

    reconciliationService = new ReminderReconciliationService(
      reminderRepo,
      scheduler,
      schedulerLock
    );
  });

  afterEach(() => {
    resetSchedulerLockForTesting();
  });

  // ---------------------------------------------------------------------------
  // 1. Reconcile started while scheduleReminder is mid-flight
  // ---------------------------------------------------------------------------
  it('does NOT cancel newly scheduled notification when reconcile runs while scheduleReminder is mid-flight', async () => {
    const scheduledAt = new Date(Date.now() + 3600000).toISOString();
    const reminder = await reminderRepo.create({
      id: 'rem-concur-sched-1',
      title: 'Mid Flight Schedule',
      scheduled_at: scheduledAt,
    });

    const enteredScheduleGate = createControllablePromise<void>();
    const scheduleGate = createControllablePromise<string>();

    // Intercept scheduleNotificationAsync: register notification in OS list, but pause resolution
    mockNotifModule.scheduleNotificationAsync = jest.fn().mockImplementation(async (req) => {
      const id = 'os-notif-midflight-1';
      scheduledList.push({
        identifier: id,
        content: req.content,
        trigger: req.trigger,
      });
      enteredScheduleGate.resolve();
      return await scheduleGate.promise;
    });

    // Start scheduleReminder (will acquire schedulerLock and pause in scheduleNotificationAsync)
    const schedulePromise = scheduler.scheduleReminder(reminder.id);

    // Wait deterministically until scheduleNotificationAsync is entered
    await enteredScheduleGate.promise;

    expect(schedulerLock.isLocked()).toBe(true);
    expect(scheduledList.length).toBe(1);
    expect(scheduledList[0].identifier).toBe('os-notif-midflight-1');

    // Launch reconcile() while scheduleReminder is mid-flight.
    // Because of the shared schedulerLock, reconcile waits for scheduleReminder to finish.
    const reconcilePromise = reconciliationService.reconcile();

    // Reconcile is queued, lock is still held
    expect(schedulerLock.isLocked()).toBe(true);

    // Now let scheduleNotificationAsync finish
    scheduleGate.resolve('os-notif-midflight-1');

    // Both should complete safely
    const [scheduleResult, reconcileResult] = await Promise.all([
      schedulePromise,
      reconcilePromise,
    ]);

    expect(scheduleResult.success).toBe(true);
    expect((scheduleResult as any).notificationId).toBe('os-notif-midflight-1');

    // Reconcile ran AFTER schedule finished: it retained the notification, did not cancel it!
    expect(reconcileResult.cancelledObsoleteCount).toBe(0);
    expect(reconcileResult.orphanedCancelledCount).toBe(0);

    // End state: exactly one live notification in OS matching the SQLite database
    const dbReminder = await reminderRepo.getById(reminder.id);
    expect(dbReminder?.notification_id).toBe('os-notif-midflight-1');
    expect(scheduledList.length).toBe(1);
    expect(scheduledList[0].identifier).toBe('os-notif-midflight-1');
    expect(schedulerLock.isLocked()).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 2. Reconcile started while rescheduleReminder is mid-flight
  // ---------------------------------------------------------------------------
  it('does NOT cancel new notification when reconcile runs while rescheduleReminder is mid-flight', async () => {
    const initialTime = new Date(Date.now() + 3600000).toISOString();
    const newTime = new Date(Date.now() + 7200000);

    // Initial reminder with existing notification
    const reminder = await reminderRepo.create({
      id: 'rem-concur-resched-1',
      title: 'Mid Flight Reschedule',
      scheduled_at: initialTime,
      notification_id: 'os-notif-original-1',
    });
    scheduledList.push({
      identifier: 'os-notif-original-1',
      content: { data: { reminderId: reminder.id, source: 'personal-ai-assistant' } },
      trigger: { date: new Date(initialTime) },
    });

    const enteredRescheduleGate = createControllablePromise<void>();
    const rescheduleGate = createControllablePromise<string>();

    mockNotifModule.scheduleNotificationAsync = jest.fn().mockImplementation(async (req) => {
      const id = 'os-notif-rescheduled-2';
      scheduledList.push({
        identifier: id,
        content: req.content,
        trigger: req.trigger,
      });
      enteredRescheduleGate.resolve();
      return await rescheduleGate.promise;
    });

    // Start rescheduleReminder
    const reschedulePromise = scheduler.rescheduleReminder(reminder.id, newTime);

    // Wait deterministically until scheduleNotificationAsync is entered
    await enteredRescheduleGate.promise;

    expect(schedulerLock.isLocked()).toBe(true);
    // At this mid-flight point, both notifications exist in scheduledList
    expect(scheduledList.map((n) => n.identifier)).toEqual([
      'os-notif-original-1',
      'os-notif-rescheduled-2',
    ]);

    // Launch reconcile() while rescheduleReminder is mid-flight
    const reconcilePromise = reconciliationService.reconcile();

    // Release reschedule
    rescheduleGate.resolve('os-notif-rescheduled-2');

    const [rescheduleResult, reconcileResult] = await Promise.all([
      reschedulePromise,
      reconcilePromise,
    ]);

    expect(rescheduleResult.success).toBe(true);
    expect((rescheduleResult as any).notificationId).toBe('os-notif-rescheduled-2');

    // End state: exactly one live notification matching the DB record
    const dbReminder = await reminderRepo.getById(reminder.id);
    expect(dbReminder?.notification_id).toBe('os-notif-rescheduled-2');
    expect(scheduledList.length).toBe(1);
    expect(scheduledList[0].identifier).toBe('os-notif-rescheduled-2');
    expect(reconcileResult.failedCount).toBe(0);
    expect(schedulerLock.isLocked()).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 3. Reconcile re-scheduling a missing notification COMPLETES without deadlock
  // ---------------------------------------------------------------------------
  it('completes reconciliation and restores missing notification without deadlock', async () => {
    const scheduledAt = new Date(Date.now() + 3600000).toISOString();
    const reminder = await reminderRepo.create({
      id: 'rem-deadlock-check',
      title: 'Missing Alert Re-schedule',
      scheduled_at: scheduledAt,
      notification_id: null,
    });

    // OS list has no notification for this reminder
    expect(scheduledList.length).toBe(0);

    // reconcile() acquires schedulerLock, finds the reminder missing in OS,
    // and calls scheduleReminderUnlocked internally under the same lock.
    const reconcileResult = await reconciliationService.reconcile();

    expect(reconcileResult.status).toBe('completed');
    expect(reconcileResult.restoredCount).toBe(1);
    expect(scheduledList.length).toBe(1);

    const dbReminder = await reminderRepo.getById(reminder.id);
    expect(dbReminder?.notification_id).toBe(scheduledList[0].identifier);
    expect(schedulerLock.isLocked()).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 4. Two concurrent reconciles are safe
  // ---------------------------------------------------------------------------
  it('deduplicates concurrent reconcile calls and maintains lock safety', async () => {
    const scheduledAt = new Date(Date.now() + 3600000).toISOString();
    await reminderRepo.create({
      id: 'rem-concurrent-recon',
      title: 'Concurrent Reconcile Check',
      scheduled_at: scheduledAt,
    });

    const enumGate = createControllablePromise<any[]>();
    const originalEnum = mockNotifModule.getAllScheduledNotificationsAsync!;
    mockNotifModule.getAllScheduledNotificationsAsync = jest.fn().mockImplementation(async () => {
      const list = await originalEnum();
      await enumGate.promise;
      return list;
    });

    // Launch 2 concurrent reconcile passes simultaneously
    const p1 = reconciliationService.reconcile();
    const p2 = reconciliationService.reconcile();

    expect(schedulerLock.isLocked()).toBe(true);

    // Resolve enumeration
    enumGate.resolve(scheduledList);

    const [r1, r2] = await Promise.all([p1, p2]);
    // Single-flight deduplication: both await the exact same execution result
    expect(r1).toBe(r2);
    expect(scheduledList.length).toBe(1);
    expect(schedulerLock.isLocked()).toBe(false);

    // Subsequent reconcile pass acquires lock cleanly
    const r3 = await reconciliationService.reconcile();
    expect(r3.status).toBe('nothing_to_repair');
    expect(scheduledList.length).toBe(1);
    expect(schedulerLock.isLocked()).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 5. The lock is released after a thrown error
  // ---------------------------------------------------------------------------
  it('releases the lock when an operation throws an error', async () => {
    const scheduledAt = new Date(Date.now() + 3600000).toISOString();
    const reminder = await reminderRepo.create({
      id: 'rem-throw-test',
      title: 'Throwing Reminder',
      scheduled_at: scheduledAt,
    });

    // Force scheduleNotificationAsync to throw an error
    mockNotifModule.scheduleNotificationAsync = jest
      .fn()
      .mockRejectedValueOnce(new Error('Hardware fault in notification service'));

    const result = await scheduler.scheduleReminder(reminder.id);
    expect(result.success).toBe(false);

    // Lock must be completely released
    expect(schedulerLock.isLocked()).toBe(false);
    expect(schedulerLock.getQueueLength()).toBe(0);

    // Next operation must be able to acquire lock without hanging
    const subsequentReminder = await reminderRepo.create({
      id: 'rem-throw-test-subsequent',
      title: 'Subsequent Reminder',
      scheduled_at: scheduledAt,
    });

    mockNotifModule.scheduleNotificationAsync = jest.fn().mockImplementation(async (req) => {
      const id = 'os-subsequent-ok';
      scheduledList.push({ identifier: id, content: req.content, trigger: req.trigger });
      return id;
    });

    const subResult = await scheduler.scheduleReminder(subsequentReminder.id);
    expect(subResult.success).toBe(true);
    expect(schedulerLock.isLocked()).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 6. Generic "unknown error" on cancel is a failure that preserves notification_id
  // ---------------------------------------------------------------------------
  it('preserves notification_id when cancel fails with a generic or unknown error', async () => {
    const reminder = await reminderRepo.create({
      id: 'rem-cancel-unknown-err',
      title: 'Cancel Unknown Error',
      scheduled_at: new Date(Date.now() + 3600000).toISOString(),
      notification_id: 'os-active-unknown-err',
    });

    // Generic error containing "unknown" or "not found" text must NOT be treated as success!
    mockNotifModule.cancelScheduledNotificationAsync = jest
      .fn()
      .mockRejectedValueOnce(new Error('Unknown native IPC bridge failure: notification not found in registry'));

    const cancelResult = await scheduler.cancelReminder(reminder.id);
    expect(cancelResult.success).toBe(false);
    if (!cancelResult.success) {
      expect(cancelResult.error).toContain('Failed to cancel OS notification');
    }

    // notification_id in SQLite is preserved so reconciliation can retry
    const dbReminder = await reminderRepo.getById(reminder.id);
    expect(dbReminder?.status).toBe('active');
    expect(dbReminder?.notification_id).toBe('os-active-unknown-err');
    expect(schedulerLock.isLocked()).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 7. Unknown ID on cancel resolves silently in expo-notifications (Finding d)
  // ---------------------------------------------------------------------------
  it('handles silent resolve on unknown notification ID per expo-notifications behavior', async () => {
    const reminder = await reminderRepo.create({
      id: 'rem-cancel-unknown-id',
      title: 'Unknown ID Silent Cancel',
      scheduled_at: new Date(Date.now() + 3600000).toISOString(),
      notification_id: 'os-nonexistent-id',
    });

    // Per finding (d), Expo's cancelScheduledNotificationAsync resolves silently for unknown IDs
    mockNotifModule.cancelScheduledNotificationAsync = jest.fn().mockResolvedValue(undefined);

    const cancelResult = await scheduler.cancelReminder(reminder.id);
    expect(cancelResult.success).toBe(true);

    const dbReminder = await reminderRepo.getById(reminder.id);
    expect(dbReminder?.status).toBe('cancelled');
    expect(dbReminder?.notification_id).toBeNull();
  });

  it('cancelOsNotification returns true on silent resolve and false on thrown error', async () => {
    mockNotifModule.cancelScheduledNotificationAsync = jest.fn().mockResolvedValue(undefined);
    const ok = await scheduler.cancelOsNotification('os-any-id');
    expect(ok).toBe(true);

    mockNotifModule.cancelScheduledNotificationAsync = jest
      .fn()
      .mockRejectedValueOnce(new Error('Fatal bridge disconnect'));
    const failed = await scheduler.cancelOsNotification('os-any-id');
    expect(failed).toBe(false);
  });
});
