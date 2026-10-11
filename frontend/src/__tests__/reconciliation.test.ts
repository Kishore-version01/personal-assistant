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
  ReminderStatus,
} from '../db';
import {
  LocalNotificationScheduler,
  NotificationsModule,
} from '../services/localScheduler';
import {
  ReminderReconciliationService,
} from '../services/reconciliation';

describe('Stage 4.3.4 — App-Wake Reconciliation Service', () => {
  let inMemoryDb: InMemorySQLiteDatabase;
  let reminderRepo: ReminderRepository;
  let scheduler: LocalNotificationScheduler;
  let reconciliationService: ReminderReconciliationService;
  let mockNotifModule: Partial<NotificationsModule>;
  let scheduledList: any[] = [];

  beforeEach(async () => {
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
        scheduledList = scheduledList.filter((item) => item.identifier !== id);
      }),
      getAllScheduledNotificationsAsync: jest.fn().mockImplementation(async () => {
        return [...scheduledList];
      }),
    };

    LocalNotificationScheduler.resetInstanceForTesting();
    scheduler = new LocalNotificationScheduler(reminderRepo);
    scheduler.setCustomNotificationsModule(mockNotifModule as NotificationsModule);

    ReminderReconciliationService.resetInstanceForTesting();
    reconciliationService = new ReminderReconciliationService(reminderRepo, scheduler);
  });

  afterEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
    LocalNotificationScheduler.resetInstanceForTesting();
    ReminderReconciliationService.resetInstanceForTesting();
  });

  describe('1. Case A: Reminder & Notification Both Exist', () => {
    it('retains existing notification without creating duplicates', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const r = await reminderRepo.create({
        id: 'rem-case-a',
        title: 'Meeting with Advisor',
        scheduled_at: scheduledAt,
      });

      // Schedule initially
      const scheduleRes = await scheduler.scheduleReminder(r.id);
      expect(scheduleRes.success).toBe(true);
      expect(scheduledList.length).toBe(1);

      // Reconcile
      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('nothing_to_repair');
      expect(recResult.retainedCount).toBe(1);
      expect(recResult.restoredCount).toBe(0);
      expect(scheduledList.length).toBe(1); // No duplicates created
    });

    it('repairs SQLite notification_id if out of sync with OS notification', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const r = await reminderRepo.create({
        id: 'rem-repair-id',
        title: 'Sync Check',
        scheduled_at: scheduledAt,
        notification_id: 'stale-os-id',
      });

      // Push real matching notification into OS list with correct metadata
      scheduledList.push({
        identifier: 'actual-os-id-123',
        content: {
          title: 'Sync Check',
          data: { reminderId: r.id, source: 'personal-ai-assistant' },
        },
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.retainedCount).toBe(1);

      // SQLite must now have the actual OS ID
      const fetched = await reminderRepo.getById(r.id);
      expect(fetched?.notification_id).toBe('actual-os-id-123');
    });
  });

  describe('2. Case B: Active Reminder Exists, Notification Missing', () => {
    it('restores missing notification for eligible future reminder', async () => {
      const futureTime = new Date(Date.now() + 7200000).toISOString();
      const r = await reminderRepo.create({
        id: 'rem-missing-notif',
        title: 'Workout Session',
        scheduled_at: futureTime,
        status: 'active',
      });

      // OS scheduled list is empty
      expect(scheduledList.length).toBe(0);

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('completed');
      expect(recResult.restoredCount).toBe(1);
      expect(scheduledList.length).toBe(1);
      expect(scheduledList[0].content.data.reminderId).toBe(r.id);

      // Reminder in SQLite now has the new notification ID
      const fetched = await reminderRepo.getById(r.id);
      expect(fetched?.notification_id).toBe(scheduledList[0].identifier);
    });
  });

  describe('3. Case C: Obsolete Notification for Inactive Reminder', () => {
    it('cancels pending notification if reminder was cancelled', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const r = await reminderRepo.create({
        id: 'rem-cancelled-cleanup',
        title: 'Cancelled Task',
        scheduled_at: scheduledAt,
        status: 'cancelled',
        notification_id: 'os-obsolete-1',
      });

      scheduledList.push({
        identifier: 'os-obsolete-1',
        content: {
          title: 'Cancelled Task',
          data: { reminderId: r.id, source: 'personal-ai-assistant' },
        },
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.cancelledObsoleteCount).toBe(1);
      expect(scheduledList.length).toBe(0);

      // In SQLite, notification_id is cleared
      const fetched = await reminderRepo.getById(r.id);
      expect(fetched?.notification_id).toBeNull();
    });

    it('cancels pending notification if reminder was completed', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const r = await reminderRepo.create({
        id: 'rem-completed-cleanup',
        title: 'Completed Task',
        scheduled_at: scheduledAt,
        status: 'completed',
        notification_id: 'os-obsolete-2',
      });

      scheduledList.push({
        identifier: 'os-obsolete-2',
        content: {
          title: 'Completed Task',
          data: { reminderId: r.id, source: 'personal-ai-assistant' },
        },
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.cancelledObsoleteCount).toBe(1);
      expect(scheduledList.length).toBe(0);
    });
  });

  describe('4. Case D: Orphaned Application Notifications', () => {
    it('cancels orphaned notification belonging to this app when reminder was deleted', async () => {
      // OS notification has source: 'personal-ai-assistant', but reminder does not exist in SQLite
      scheduledList.push({
        identifier: 'os-orphan-99',
        content: {
          title: 'Deleted Reminder',
          data: { reminderId: 'deleted-rem-uuid', source: 'personal-ai-assistant' },
        },
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.orphanedCancelledCount).toBe(1);
      expect(scheduledList.length).toBe(0);
    });

    it('strictly preserves unrelated notifications belonging to other features or apps', async () => {
      // Unrelated notification without our app source
      scheduledList.push({
        identifier: 'third-party-notification-id',
        content: {
          title: 'Alarm Clock Alert',
          data: { source: 'other-clock-app' },
        },
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.orphanedCancelledCount).toBe(0);
      expect(scheduledList.length).toBe(1);
      expect(scheduledList[0].identifier).toBe('third-party-notification-id');
    });
  });

  describe('5. Case E: Past-Due Reminder Policy', () => {
    it('does NOT schedule expired/past-due reminders as immediate alerts', async () => {
      // Active reminder whose scheduled time has passed
      const pastTime = new Date(Date.now() - 300000).toISOString();
      const r = await reminderRepo.create({
        id: 'rem-past-due-check',
        title: 'Expired Meeting',
        scheduled_at: pastTime,
        status: 'active',
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.pastDueSkippedCount).toBe(1);
      expect(recResult.restoredCount).toBe(0);

      // Notification was NOT scheduled
      expect(scheduledList.length).toBe(0);

      // Reminder remains preserved in database
      const fetched = await reminderRepo.getById(r.id);
      expect(fetched?.status).toBe('active');
    });
  });

  describe('6. Error & Failure Handling (Cases F, G, H, I)', () => {
    it('handles permission denied gracefully without modifying database', async () => {
      mockNotifModule.getPermissionsAsync = jest.fn().mockResolvedValue({
        granted: false,
        status: 'denied',
        canAskAgain: false,
      });

      const r = await reminderRepo.create({
        title: 'Permission Denied Check',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('permission_denied');

      const fetched = await reminderRepo.getById(r.id);
      expect(fetched?.status).toBe('active');
    });

    it('handles unsupported environment (e.g. Android Expo Go)', async () => {
      scheduler.setCustomNotificationsModule(null);

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('unsupported_environment');
    });

    it('handles database access failure without speculative cancellations', async () => {
      scheduledList.push({
        identifier: 'preserve-on-db-fail',
        content: {
          title: 'Do Not Delete',
          data: { reminderId: 'any-id', source: 'personal-ai-assistant' },
        },
      });

      jest.spyOn(reminderRepo, 'list').mockRejectedValueOnce(new Error('Simulated SQLite disk corruption'));

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('database_failure');

      // Crucial: OS notifications must NOT be cancelled speculatively!
      expect(scheduledList.length).toBe(1);
    });

    it('handles notification enumeration failure without mass rescheduling', async () => {
      const r = await reminderRepo.create({
        title: 'Do Not Duplicate',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
      });

      mockNotifModule.getAllScheduledNotificationsAsync = jest
        .fn()
        .mockRejectedValueOnce(new Error('OS IPC enumeration failure'));

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('enumeration_failure');

      // Crucial: Nothing was scheduled or duplicated
      expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();
    });
  });

  describe('7. Concurrency & Idempotency', () => {
    it('deduplicates concurrent reconciliation calls via single-flight promise', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      await reminderRepo.create({
        title: 'Concurrent Task',
        scheduled_at: scheduledAt,
      });

      // Launch 3 concurrent reconciliation requests simultaneously
      const [res1, res2, res3] = await Promise.all([
        reconciliationService.reconcile(),
        reconciliationService.reconcile(),
        reconciliationService.reconcile(),
      ]);

      // All 3 await the exact same in-flight execution
      expect(res1).toBe(res2);
      expect(res2).toBe(res3);

      // Only 1 notification scheduled
      expect(scheduledList.length).toBe(1);
    });

    it('is completely idempotent when run repeatedly', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      await reminderRepo.create({
        title: 'Idempotency Check',
        scheduled_at: scheduledAt,
      });

      // First run restores missing notification
      const run1 = await reconciliationService.reconcile();
      expect(run1.restoredCount).toBe(1);
      expect(scheduledList.length).toBe(1);

      // Second run detects everything is in sync
      const run2 = await reconciliationService.reconcile();
      expect(run2.status).toBe('nothing_to_repair');
      expect(run2.retainedCount).toBe(1);
      expect(run2.restoredCount).toBe(0);
      expect(scheduledList.length).toBe(1);
    });
  });

  describe('8. Privacy & Network Boundary Invariant', () => {
    it('executes reconciliation strictly locally with zero network requests', async () => {
      const fetchSpy = jest.fn();
      (globalThis as any).fetch = fetchSpy;

      await reminderRepo.create({
        title: 'Offline Reconciliation Task',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
      });

      await reconciliationService.reconcile();

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('9. Android Expo Go Reconciliation Support', () => {
    beforeEach(() => {
      mockPlatformOS = 'android';
      mockIsRunningInExpoGo = true;
    });

    afterEach(() => {
      mockPlatformOS = 'ios';
      mockIsRunningInExpoGo = false;
    });

    it('proceeds with reconciliation in Android Expo Go instead of rejecting with unsupported_environment', async () => {
      const futureTime = new Date(Date.now() + 7200000).toISOString();
      await reminderRepo.create({
        id: 'android-expo-rec-1',
        title: 'Call Doctor',
        scheduled_at: futureTime,
        status: 'active',
        notification_id: null,
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('completed');
      expect(recResult.restoredCount).toBe(1);
      expect(scheduledList.length).toBe(1);

      // Verify the restored notification includes the app marker
      expect(scheduledList[0].content.data.source).toBe('personal-ai-assistant');
      expect(scheduledList[0].content.data.reminderId).toBe('android-expo-rec-1');
    });

    it('preserves unrelated external notifications during Android Expo Go reconciliation', async () => {
      // Unrelated notification from another app or service
      scheduledList.push({
        identifier: 'foreign-notification-id-999',
        content: {
          title: 'Third Party Alarm',
          data: { source: 'calendar-sync-app' },
        },
      });

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('nothing_to_repair');

      // The unrelated notification must NOT be touched or cancelled
      expect(scheduledList.some((n) => n.identifier === 'foreign-notification-id-999')).toBe(true);
      expect(mockNotifModule.cancelScheduledNotificationAsync).not.toHaveBeenCalled();
    });

    it('returns unsupported_environment when local notifications are disabled (e.g. Web)', async () => {
      mockPlatformOS = 'web';

      const recResult = await reconciliationService.reconcile();
      expect(recResult.status).toBe('unsupported_environment');
      expect(recResult.error).toContain('Web platform does not support native mobile OS scheduled notifications');
    });
  });
});
