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
  ConversationRepository,
  MessageRepository,
  MemoryRepository,
} from '../db';
import {
  LocalNotificationScheduler,
  NotificationsModule,
} from '../services/localScheduler';
import {
  ReminderReconciliationService,
} from '../services/reconciliation';

describe('Phase 4.3.5 — Full Local Engine End-to-End Integration Suite', () => {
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
        const id = 'os-e2e-id-' + Math.random().toString(36).substring(2, 9);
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

  // ---------------------------------------------------------------------------
  // SCENARIO 1: Create reminder -> persist -> schedule notification -> verify ID persistence
  // ---------------------------------------------------------------------------
  it('SCENARIO 1: Creates reminder, persists to SQLite, schedules with OS, and verifies ID persistence', async () => {
    const futureTime = new Date(Date.now() + 3600000).toISOString();
    const created = await reminderRepo.create({
      id: 'e2e-scenario-1',
      title: 'Prepare Lecture Slides',
      body: 'Review chapter 3 diagrams',
      scheduled_at: futureTime,
    });

    expect(created.id).toBe('e2e-scenario-1');
    expect(created.status).toBe('active');
    expect(created.notification_id).toBeNull();

    // Schedule through scheduler
    const scheduleRes = await scheduler.scheduleReminder(created.id);
    expect(scheduleRes.success).toBe(true);
    if (scheduleRes.success) {
      expect(scheduleRes.notificationId).toBeDefined();
      expect(scheduledList.length).toBe(1);
      expect(scheduledList[0].identifier).toBe(scheduleRes.notificationId);
      expect(scheduledList[0].content.data.reminderId).toBe(created.id);
      expect(scheduledList[0].content.data.source).toBe('personal-ai-assistant');
    }

    // Verify persistence in SQLite
    const fetched = await reminderRepo.getById(created.id);
    expect(fetched?.notification_id).toBe(scheduledList[0].identifier);
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 2: Create reminder -> schedule -> cancel -> verify local state and cancellation
  // ---------------------------------------------------------------------------
  it('SCENARIO 2: Schedules reminder then cancels it, verifying OS cancellation and database state', async () => {
    const futureTime = new Date(Date.now() + 3600000).toISOString();
    const created = await reminderRepo.create({
      id: 'e2e-scenario-2',
      title: 'Team Sync',
      scheduled_at: futureTime,
    });

    await scheduler.scheduleReminder(created.id);
    expect(scheduledList.length).toBe(1);

    // Cancel reminder
    const cancelRes = await scheduler.cancelReminder(created.id);
    expect(cancelRes.success).toBe(true);
    if (cancelRes.success) {
      expect(cancelRes.reminder.status).toBe('cancelled');
      expect(cancelRes.reminder.notification_id).toBeNull();
    }

    // OS notification was removed
    expect(scheduledList.length).toBe(0);

    const fetched = await reminderRepo.getById(created.id);
    expect(fetched?.status).toBe('cancelled');
    expect(fetched?.notification_id).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 3: Create reminder -> schedule -> complete -> verify it cannot be rescheduled
  // ---------------------------------------------------------------------------
  it('SCENARIO 3: Completes a reminder and verifies it cannot be scheduled again', async () => {
    const futureTime = new Date(Date.now() + 3600000).toISOString();
    const created = await reminderRepo.create({
      id: 'e2e-scenario-3',
      title: 'Read Article',
      scheduled_at: futureTime,
    });

    await scheduler.scheduleReminder(created.id);
    expect(scheduledList.length).toBe(1);

    // Complete reminder
    const completeRes = await scheduler.completeReminder(created.id);
    expect(completeRes.success).toBe(true);
    expect(scheduledList.length).toBe(0);

    // Attempting to schedule again must fail
    const reScheduleRes = await scheduler.scheduleReminder(created.id);
    expect(reScheduleRes.success).toBe(false);
    if (!reScheduleRes.success) {
      expect(reScheduleRes.reason).toBe('inactive_reminder');
    }
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 4: Create reminder -> schedule -> simulate app restart -> reconcile -> verify no duplicate
  // ---------------------------------------------------------------------------
  it('SCENARIO 4: Simulates app restart and verifies reconciliation does not duplicate existing notification', async () => {
    const futureTime = new Date(Date.now() + 3600000).toISOString();
    const created = await reminderRepo.create({
      id: 'e2e-scenario-4',
      title: 'Lab Experiment',
      scheduled_at: futureTime,
    });

    await scheduler.scheduleReminder(created.id);
    expect(scheduledList.length).toBe(1);
    const originalOsId = scheduledList[0].identifier;

    // Simulate app restart: close DB and reopen with persisted data
    await DatabaseManager.getInstance().closeDatabase();
    const reopenedDb = inMemoryDb.cloneForReopen();
    DatabaseManager.getInstance().setCustomProvider(async () => reopenedDb);

    const newRepo = new ReminderRepository();
    const newScheduler = new LocalNotificationScheduler(newRepo);
    newScheduler.setCustomNotificationsModule(mockNotifModule as NotificationsModule);
    const newReconciliation = new ReminderReconciliationService(newRepo, newScheduler);

    // Reconcile on app restart
    const recRes = await newReconciliation.reconcile();
    expect(recRes.status).toBe('nothing_to_repair');
    expect(recRes.retainedCount).toBe(1);
    expect(recRes.restoredCount).toBe(0);
    expect(scheduledList.length).toBe(1);
    expect(scheduledList[0].identifier).toBe(originalOsId);
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 5: Create reminder -> simulate missing OS notification -> reconcile -> verify restoration
  // ---------------------------------------------------------------------------
  it('SCENARIO 5: Detects missing OS notification on startup and restores it safely', async () => {
    const futureTime = new Date(Date.now() + 3600000).toISOString();
    const created = await reminderRepo.create({
      id: 'e2e-scenario-5',
      title: 'Doctor Appointment',
      scheduled_at: futureTime,
      notification_id: 'wiped-after-reboot-id',
    });

    // OS list is empty (e.g. wiped after device reboot)
    expect(scheduledList.length).toBe(0);

    const recRes = await reconciliationService.reconcile();
    expect(recRes.status).toBe('completed');
    expect(recRes.restoredCount).toBe(1);
    expect(scheduledList.length).toBe(1);
    expect(scheduledList[0].content.data.reminderId).toBe(created.id);

    // SQLite is updated with the newly restored OS ID
    const fetched = await reminderRepo.getById(created.id);
    expect(fetched?.notification_id).toBe(scheduledList[0].identifier);
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 6: Notification enumeration failure -> reconcile -> verify no mass rescheduling
  // ---------------------------------------------------------------------------
  it('SCENARIO 6: Handles enumeration failure without mass rescheduling', async () => {
    await reminderRepo.create({
      title: 'Enumeration Fail Test',
      scheduled_at: new Date(Date.now() + 3600000).toISOString(),
    });

    mockNotifModule.getAllScheduledNotificationsAsync = jest
      .fn()
      .mockRejectedValueOnce(new Error('IPC enumeration failure'));

    const recRes = await reconciliationService.reconcile();
    expect(recRes.status).toBe('enumeration_failure');

    // No notifications scheduled
    expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 7: Database failure -> reconcile -> verify no speculative cancellation
  // ---------------------------------------------------------------------------
  it('SCENARIO 7: Handles database failure without speculative notification cancellations', async () => {
    scheduledList.push({
      identifier: 'keep-os-id-7',
      content: {
        title: 'Do Not Delete',
        data: { reminderId: 'e2e-7', source: 'personal-ai-assistant' },
      },
    });

    jest.spyOn(reminderRepo, 'list').mockRejectedValueOnce(new Error('SQLite locked'));

    const recRes = await reconciliationService.reconcile();
    expect(recRes.status).toBe('database_failure');

    // OS notification was NOT deleted
    expect(scheduledList.length).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 8: Scheduling success + DB persistence failure + rollback failure -> reports partial failure
  // ---------------------------------------------------------------------------
  it('SCENARIO 8: Reports critical partial failure when DB persistence and OS rollback both fail', async () => {
    const reminder = await reminderRepo.create({
      title: 'Rollback Fail Test',
      scheduled_at: new Date(Date.now() + 3600000).toISOString(),
    });

    // Simulate DB update failure
    jest.spyOn(reminderRepo, 'update').mockRejectedValueOnce(new Error('Disk failure'));

    // Simulate OS cancellation failure during rollback
    mockNotifModule.cancelScheduledNotificationAsync = jest
      .fn()
      .mockRejectedValueOnce(new Error('Bridge failure during rollback'));

    const result = await scheduler.scheduleReminder(reminder.id);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.reason).toBe('scheduling_failed');
      expect(result.error).toContain('CRITICAL');
      expect(result.error).toContain('rollback failed');
    }
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 9: Cancellation failure -> notification ID is not discarded in SQLite
  // ---------------------------------------------------------------------------
  it('SCENARIO 9: Preserves notification_id in SQLite if OS cancellation fails', async () => {
    const reminder = await reminderRepo.create({
      id: 'rem-cancel-fail',
      title: 'Cancel Fail Test',
      scheduled_at: new Date(Date.now() + 3600000).toISOString(),
      notification_id: 'os-active-cancel-fail',
    });

    mockNotifModule.cancelScheduledNotificationAsync = jest
      .fn()
      .mockRejectedValueOnce(new Error('Native OS cancellation rejected'));

    const cancelRes = await scheduler.cancelReminder(reminder.id);
    expect(cancelRes.success).toBe(false);
    if (!cancelRes.success) {
      expect(cancelRes.error).toContain('Failed to cancel OS notification');
    }

    // SQLite notification_id must NOT be discarded
    const fetched = await reminderRepo.getById(reminder.id);
    expect(fetched?.status).toBe('active');
    expect(fetched?.notification_id).toBe('os-active-cancel-fail');
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 10: Concurrent and repeated reconciliation -> verify duplicate prevention
  // ---------------------------------------------------------------------------
  it('SCENARIO 10: Prevents duplicate notifications during concurrent and repeated reconciliation', async () => {
    await reminderRepo.create({
      title: 'Concurrent E2E',
      scheduled_at: new Date(Date.now() + 3600000).toISOString(),
    });

    // Concurrent calls
    const [p1, p2, p3] = await Promise.all([
      reconciliationService.reconcile(),
      reconciliationService.reconcile(),
      reconciliationService.reconcile(),
    ]);

    expect(p1).toBe(p2);
    expect(p2).toBe(p3);
    expect(scheduledList.length).toBe(1);

    // Sequential second call
    const p4 = await reconciliationService.reconcile();
    expect(p4.status).toBe('nothing_to_repair');
    expect(p4.retainedCount).toBe(1);
    expect(scheduledList.length).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // SCENARIO 11: Local reminder workflow with network blocked -> verifies zero network requests
  // ---------------------------------------------------------------------------
  it('SCENARIO 11: Executes full end-to-end reminder, message, conversation, memory workflows with zero network calls', async () => {
    const fetchSpy = jest.fn();
    (globalThis as any).fetch = fetchSpy;

    const convRepo = new ConversationRepository();
    const msgRepo = new MessageRepository();
    const memRepo = new MemoryRepository();

    // 1. Create conversation and message
    const conv = await convRepo.create({ title: 'Local Planning' });
    await msgRepo.create({
      conversation_id: conv.id,
      role: 'user',
      content: 'Plan study schedule',
    });

    // 2. Create local memory
    await memRepo.create({
      memory_type: 'preference',
      content: 'Morning study',
    });

    // 3. Create, schedule, reconcile, cancel reminder
    const rem = await reminderRepo.create({
      title: 'Morning Study Session',
      scheduled_at: new Date(Date.now() + 3600000).toISOString(),
    });
    await scheduler.scheduleReminder(rem.id);
    await reconciliationService.reconcile();
    await scheduler.cancelReminder(rem.id);

    // Verify 0 network requests
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
