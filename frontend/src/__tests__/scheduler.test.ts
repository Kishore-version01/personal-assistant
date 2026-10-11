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

describe('Stage 4.3.3 — Native OS Notification Scheduler', () => {
  let inMemoryDb: InMemorySQLiteDatabase;
  let reminderRepo: ReminderRepository;
  let scheduler: LocalNotificationScheduler;
  let mockNotifModule: Partial<NotificationsModule>;

  beforeEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);
    reminderRepo = new ReminderRepository();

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
      scheduleNotificationAsync: jest.fn().mockResolvedValue('os-notif-uuid-999'),
      cancelScheduledNotificationAsync: jest.fn().mockResolvedValue(undefined),
      getAllScheduledNotificationsAsync: jest.fn().mockResolvedValue([]),
    };

    LocalNotificationScheduler.resetInstanceForTesting();
    scheduler = new LocalNotificationScheduler(reminderRepo);
    scheduler.setCustomNotificationsModule(mockNotifModule as NotificationsModule);
  });

  afterEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
    LocalNotificationScheduler.resetInstanceForTesting();
  });

  describe('1. Permission Handling & Degradation', () => {
    it('schedules successfully when permission is granted', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const reminder = await reminderRepo.create({
        id: 'rem-perm-granted',
        title: 'Study Physics',
        body: 'Chapter 5',
        scheduled_at: scheduledAt,
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.notificationId).toBe('os-notif-uuid-999');
        expect(result.reminder.notification_id).toBe('os-notif-uuid-999');
      }

      expect(mockNotifModule.getPermissionsAsync).toHaveBeenCalled();
      expect(mockNotifModule.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
    });

    it('gracefully fails and preserves reminder record when permission is denied', async () => {
      mockNotifModule.getPermissionsAsync = jest.fn().mockResolvedValue({
        granted: false,
        status: 'denied',
        canAskAgain: false,
      });

      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const reminder = await reminderRepo.create({
        id: 'rem-perm-denied',
        title: 'Call Dentist',
        scheduled_at: scheduledAt,
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.reason).toBe('permission_denied');
      }

      // Verify that native schedule was NOT called
      expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();

      // Verify that reminder record is PRESERVED in SQLite without notification_id
      const fetched = await reminderRepo.getById(reminder.id);
      expect(fetched).not.toBeNull();
      expect(fetched?.status).toBe('active');
      expect(fetched?.notification_id).toBeNull();
    });

    it('requests permission if undetermined and canAskAgain is true', async () => {
      mockNotifModule.getPermissionsAsync = jest.fn().mockResolvedValue({
        granted: false,
        status: 'undetermined',
        canAskAgain: true,
      });
      mockNotifModule.requestPermissionsAsync = jest.fn().mockResolvedValue({
        granted: true,
        status: 'granted',
        canAskAgain: true,
      });

      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const reminder = await reminderRepo.create({
        title: 'Permission Request Test',
        scheduled_at: scheduledAt,
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(true);
      expect(mockNotifModule.requestPermissionsAsync).toHaveBeenCalledTimes(1);
    });

    it('handles unsupported environment without crashing and preserves reminder', async () => {
      scheduler.setCustomNotificationsModule(null);

      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const reminder = await reminderRepo.create({
        title: 'Expo Go Unsupported Test',
        scheduled_at: scheduledAt,
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.reason).toBe('unsupported_environment');
      }

      // Reminder is preserved
      const fetched = await reminderRepo.getById(reminder.id);
      expect(fetched).not.toBeNull();
      expect(fetched?.notification_id).toBeNull();
    });
  });

  describe('2. Scheduling & Notification Content', () => {
    it('passes content, stable reminder ID in metadata, and trigger to native API', async () => {
      const futureTime = new Date(Date.now() + 7200000);
      const reminder = await reminderRepo.create({
        id: 'rem-metadata-001',
        title: 'Team Meeting',
        body: 'Discuss Q4 roadmaps',
        scheduled_at: futureTime.toISOString(),
      });

      await scheduler.scheduleReminder(reminder.id);

      expect(mockNotifModule.scheduleNotificationAsync).toHaveBeenCalledWith({
        content: {
          title: 'Team Meeting',
          body: 'Discuss Q4 roadmaps',
          data: {
            reminderId: 'rem-metadata-001',
            source: 'personal-ai-assistant',
          },
          sound: true,
        },
        trigger: {
          type: 'date',
          date: futureTime,
        },
      });
    });

    it('persists returned notification_id to SQLite', async () => {
      const reminder = await reminderRepo.create({
        title: 'Persist ID Test',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(true);

      const fetched = await reminderRepo.getById(reminder.id);
      expect(fetched?.notification_id).toBe('os-notif-uuid-999');
    });
  });

  describe('3. Partial Failure Recovery', () => {
    it('rolls back and cancels OS notification if persisting to SQLite fails', async () => {
      const reminder = await reminderRepo.create({
        title: 'Rollback Test',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
      });

      // Force update to fail to simulate database write failure after OS scheduling
      jest.spyOn(reminderRepo, 'update').mockRejectedValueOnce(new Error('Simulated SQLite disk error'));

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.reason).toBe('scheduling_failed');
        expect(result.error).toContain('OS notification was rolled back');
      }

      // CRITICAL INVARIANT: The OS notification must have been cancelled to prevent orphaned alerts!
      expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledWith('os-notif-uuid-999');
    });

    it('handles failure when scheduleNotificationAsync throws', async () => {
      mockNotifModule.scheduleNotificationAsync = jest
        .fn()
        .mockRejectedValueOnce(new Error('Native OS scheduler error'));

      const reminder = await reminderRepo.create({
        title: 'Native Failure Test',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.reason).toBe('scheduling_failed');
        expect(result.error).toContain('Native OS scheduler error');
      }

      const fetched = await reminderRepo.getById(reminder.id);
      expect(fetched?.notification_id).toBeNull();
    });
  });

  describe('4. Inactive & Duplicate Protection', () => {
    it('refuses to schedule completed, cancelled, or missed reminders', async () => {
      const base = Date.now();
      const rCompleted = await reminderRepo.create({
        title: 'Completed',
        scheduled_at: new Date(base + 10000).toISOString(),
        status: 'completed',
      });
      const rCancelled = await reminderRepo.create({
        title: 'Cancelled',
        scheduled_at: new Date(base + 20000).toISOString(),
        status: 'cancelled',
      });
      const rMissed = await reminderRepo.create({
        title: 'Missed',
        scheduled_at: new Date(base + 30000).toISOString(),
        status: 'missed',
      });

      for (const r of [rCompleted, rCancelled, rMissed]) {
        const result = await scheduler.scheduleReminder(r.id);
        expect(result.success).toBe(false);
        if (!result.success) {
          expect(result.reason).toBe('inactive_reminder');
        }
      }

      expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();
    });

    it('refuses to schedule a reminder that is already scheduled', async () => {
      const reminder = await reminderRepo.create({
        title: 'Already Scheduled',
        scheduled_at: new Date(Date.now() + 10000).toISOString(),
        notification_id: 'existing-os-id',
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.reason).toBe('already_scheduled');
      }
      expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();
    });
  });

  describe('5. Past-Due Reminder Policy', () => {
    it('refuses to schedule expired/past-due reminders as immediate alerts', async () => {
      // Reminder scheduled in the past
      const pastTime = new Date(Date.now() - 60000).toISOString();
      const reminder = await reminderRepo.create({
        title: 'Past Due Reminder',
        scheduled_at: pastTime,
        status: 'active',
      });

      const result = await scheduler.scheduleReminder(reminder.id);
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.reason).toBe('past_due');
      }

      // Must NOT schedule an immediate OS notification
      expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();

      // Reminder remains preserved in database
      const fetched = await reminderRepo.getById(reminder.id);
      expect(fetched?.status).toBe('active');
      expect(fetched?.notification_id).toBeNull();
    });
  });

  describe('6. Cancellation & Completion', () => {
    it('cancels pending OS notification and marks reminder cancelled in SQLite', async () => {
      const reminder = await reminderRepo.create({
        title: 'To Be Cancelled',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
        notification_id: 'os-active-id-1',
      });

      const result = await scheduler.cancelReminder(reminder.id);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.reminder.status).toBe('cancelled');
        expect(result.reminder.notification_id).toBeNull();
      }

      expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledWith('os-active-id-1');

      const fetched = await reminderRepo.getById(reminder.id);
      expect(fetched?.status).toBe('cancelled');
      expect(fetched?.notification_id).toBeNull();
    });

    it('cancels pending OS notification and marks reminder completed in SQLite', async () => {
      const reminder = await reminderRepo.create({
        title: 'To Be Completed',
        scheduled_at: new Date(Date.now() + 100000).toISOString(),
        notification_id: 'os-active-id-2',
      });

      const result = await scheduler.completeReminder(reminder.id);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.reminder.status).toBe('completed');
        expect(result.reminder.notification_id).toBeNull();
      }

      expect(mockNotifModule.cancelScheduledNotificationAsync).toHaveBeenCalledWith('os-active-id-2');

      const fetched = await reminderRepo.getById(reminder.id);
      expect(fetched?.status).toBe('completed');
      expect(fetched?.notification_id).toBeNull();
    });

    it('returns error if cancelling or completing a non-existent reminder', async () => {
      const resCancel = await scheduler.cancelReminder('unknown-id');
      expect(resCancel.success).toBe(false);

      const resComplete = await scheduler.completeReminder('unknown-id');
      expect(resComplete.success).toBe(false);
    });
  });

  describe('7. Privacy & Network Isolation Invariant', () => {
    it('executes all scheduling and cancellation operations strictly offline', async () => {
      const fetchSpy = jest.fn();
      (globalThis as any).fetch = fetchSpy;

      const reminder = await reminderRepo.create({
        title: 'Local Privacy Schedule',
        scheduled_at: new Date(Date.now() + 500000).toISOString(),
      });

      await scheduler.scheduleReminder(reminder.id);
      await scheduler.cancelReminder(reminder.id);

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('8. Android Expo Go Notification Support', () => {
    beforeEach(() => {
      mockPlatformOS = 'android';
      mockIsRunningInExpoGo = true;
    });

    afterEach(() => {
      mockPlatformOS = 'ios';
      mockIsRunningInExpoGo = false;
    });

    it('reaches local permission APIs instead of returning unsupported_environment in Android Expo Go', async () => {
      const permResult = await scheduler.ensurePermissions();
      expect(permResult.granted).toBe(true);
      expect(permResult.status).toBe('granted');
      expect(mockNotifModule.getPermissionsAsync).toHaveBeenCalled();
    });

    it('schedules a local reminder in Android Expo Go, preserving ownership metadata and persisting ID', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const reminder = await reminderRepo.create({
        id: 'android-expo-rem-1',
        title: 'Water Plants',
        body: 'Front porch ferns',
        scheduled_at: scheduledAt,
      });

      const schedResult = await scheduler.scheduleReminder(reminder.id);
      expect(schedResult.success).toBe(true);
      if (schedResult.success) {
        expect(schedResult.notificationId).toBe('os-notif-uuid-999');
        expect(schedResult.reminder.notification_id).toBe('os-notif-uuid-999');
      }

      // Verify native invocation had the stable reminder ID and application source marker
      expect(mockNotifModule.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.objectContaining({
            title: 'Water Plants',
            body: 'Front porch ferns',
            data: {
              reminderId: 'android-expo-rem-1',
              source: 'personal-ai-assistant',
            },
          }),
        })
      );

      // Verify persistence in SQLite
      const fetched = await reminderRepo.getById('android-expo-rem-1');
      expect(fetched?.notification_id).toBe('os-notif-uuid-999');
    });

    it('reports explicit failure when permission is denied in Android Expo Go without speculatively scheduling', async () => {
      mockNotifModule.getPermissionsAsync = jest.fn().mockResolvedValue({
        granted: false,
        status: 'denied',
        canAskAgain: false,
      });

      const reminder = await reminderRepo.create({
        id: 'android-expo-denied',
        title: 'Check Mail',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
      });

      const schedResult = await scheduler.scheduleReminder(reminder.id);
      expect(schedResult.success).toBe(false);
      if (!schedResult.success) {
        expect(schedResult.reason).toBe('permission_denied');
        expect(schedResult.error).toContain('denied by the user');
      }

      expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();

      // Reminder is preserved in SQLite without notification_id
      const fetched = await reminderRepo.getById('android-expo-denied');
      expect(fetched?.status).toBe('active');
      expect(fetched?.notification_id).toBeNull();
    });

    it('handles genuine native scheduling errors in Android Expo Go without falsely claiming success', async () => {
      mockNotifModule.scheduleNotificationAsync = jest
        .fn()
        .mockRejectedValueOnce(new Error('Android AlarmManager quota exceeded'));

      const reminder = await reminderRepo.create({
        id: 'android-expo-native-fail',
        title: 'Native Failure',
        scheduled_at: new Date(Date.now() + 3600000).toISOString(),
      });

      const schedResult = await scheduler.scheduleReminder(reminder.id);
      expect(schedResult.success).toBe(false);
      if (!schedResult.success) {
        expect(schedResult.reason).toBe('scheduling_failed');
        expect(schedResult.error).toContain('Android AlarmManager quota exceeded');
      }

      const fetched = await reminderRepo.getById('android-expo-native-fail');
      expect(fetched?.notification_id).toBeNull();
    });

    it('reuses existing OS notification in Android Expo Go when pre-scheduling duplicate check matches', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const reminder = await reminderRepo.create({
        id: 'android-expo-dup-check',
        title: 'Duplicate Check',
        scheduled_at: scheduledAt,
      });

      mockNotifModule.getAllScheduledNotificationsAsync = jest.fn().mockResolvedValue([
        {
          identifier: 'existing-android-expo-notif-777',
          content: {
            title: 'Duplicate Check',
            data: {
              reminderId: 'android-expo-dup-check',
              source: 'personal-ai-assistant',
            },
          },
        },
      ]);

      const schedResult = await scheduler.scheduleReminder(reminder.id);
      expect(schedResult.success).toBe(true);
      if (schedResult.success) {
        expect(schedResult.notificationId).toBe('existing-android-expo-notif-777');
      }

      // Crucial: scheduleNotificationAsync must NOT have been called
      expect(mockNotifModule.scheduleNotificationAsync).not.toHaveBeenCalled();

      // SQLite must be updated with reused ID
      const fetched = await reminderRepo.getById('android-expo-dup-check');
      expect(fetched?.notification_id).toBe('existing-android-expo-notif-777');
    });
  });
});
