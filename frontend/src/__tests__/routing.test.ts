// Mocks for React Native and Expo in Node Jest
jest.mock('react-native', () => ({
  Platform: { OS: 'ios', select: (obj: any) => obj.ios || obj.default },
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
}));
jest.mock('expo', () => ({
  isRunningInExpoGo: () => false,
}));
jest.mock('expo-device', () => ({
  isDevice: true,
}));
jest.mock('expo-constants', () => ({
  default: { executionEnvironment: 'bare' },
  ExecutionEnvironment: { Bare: 'bare', Standalone: 'standalone', StoreClient: 'storeClient' },
}));

import { DeterministicRouter, parseTargetTime, parseReminderIntent } from '../services/deterministicRouter';
import { parseScheduleCommand } from '../services/scheduling/commandParser';
import { ReminderRepository } from '../db/repositories/reminderRepository';
import { MemoryRepository } from '../db/repositories/memoryRepository';
import { LocalNotificationScheduler } from '../services/localScheduler';
import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { runMigrations } from '../db/schema';

describe('DeterministicRouter (Client-Side Deterministic-First Engine)', () => {
  let db: InMemorySQLiteDatabase;
  let reminderRepo: ReminderRepository;
  let memoryRepo: MemoryRepository;
  let mockScheduler: any;
  let router: DeterministicRouter;

  const fixedNow = new Date('2026-10-10T12:00:00Z');

  beforeEach(async () => {
    db = new InMemorySQLiteDatabase();
    await runMigrations(db);
    reminderRepo = new ReminderRepository(async () => db);
    memoryRepo = new MemoryRepository(async () => db);
    mockScheduler = {
      scheduleReminder: jest.fn().mockResolvedValue({ success: true, osNotificationId: 'os-notif-123' }),
      cancelReminder: jest.fn().mockResolvedValue({ success: true }),
    };
    router = new DeterministicRouter({
      reminderRepo,
      memoryRepo,
      scheduler: mockScheduler,
    });
  });

  describe('parseTargetTime utility', () => {
    it('parses relative duration in minutes correctly', () => {
      const parsed = parseTargetTime('in 30 minutes', fixedNow);
      expect(parsed).not.toBeNull();
      expect(parsed?.getTime()).toBe(fixedNow.getTime() + 30 * 60 * 1000);
    });

    it('parses relative duration in hours correctly', () => {
      const parsed = parseTargetTime('in 2 hours', fixedNow);
      expect(parsed).not.toBeNull();
      expect(parsed?.getTime()).toBe(fixedNow.getTime() + 2 * 60 * 60 * 1000);
    });

    it('parses clock time with AM/PM', () => {
      const parsed = parseTargetTime('at 7 PM', fixedNow);
      expect(parsed).not.toBeNull();
      expect(parsed?.getHours()).toBe(19);
      expect(parsed?.getMinutes()).toBe(0);
    });

    it('parses tomorrow with clock time', () => {
      const parsed = parseTargetTime('tomorrow at 10 AM', fixedNow);
      expect(parsed).not.toBeNull();
      expect(parsed?.getDate()).toBe(fixedNow.getDate() + 1);
      expect(parsed?.getHours()).toBe(10);
    });
  });

  describe('Reminder Intent Execution', () => {
    it('creates reminder and schedules notification locally without calling external AI', async () => {
      const result = await router.routeAndExecute('Remind me to study mathematics at 7 PM', fixedNow);

      expect(result.handled).toBe(true);
      expect(result.route).toBe('deterministic');
      expect(result.action).toBe('create_reminder');
      expect(result.response).toContain('study mathematics');

      // Verify persisted in SQLite
      const active = await reminderRepo.getActiveReminders();
      expect(active.length).toBe(1);
      expect(active[0].title).toBe('study mathematics');
    });

    it('lists active reminders locally', async () => {
      await reminderRepo.create({
        title: 'Walk the dog',
        scheduled_at: new Date('2026-10-10T15:00:00Z').toISOString(),
      });

      const result = await router.routeAndExecute('Show my reminders', fixedNow);

      expect(result.handled).toBe(true);
      expect(result.route).toBe('deterministic');
      expect(result.action).toBe('list_reminders');
      expect(result.response).toContain('Walk the dog');
    });

    it('cancels reminder by title locally', async () => {
      const rem = await reminderRepo.create({
        title: 'Call dentist',
        scheduled_at: new Date('2026-10-10T16:00:00Z').toISOString(),
      });

      const result = await router.routeAndExecute('Cancel reminder Call dentist', fixedNow);

      expect(result.handled).toBe(true);
      expect(result.route).toBe('deterministic');
      expect(result.action).toBe('cancel_reminder');
      expect(result.response).toContain('Cancelled reminder');

      // Verify cancelled in repo
      const fetched = await reminderRepo.getById(rem.id);
      expect(fetched?.status).toBe('cancelled');
    });
  });

  describe('Local Memory Intent Execution', () => {
    it('saves fact to local memory deterministically', async () => {
      const result = await router.routeAndExecute('Remember that my sister lives in London', fixedNow);

      expect(result.handled).toBe(true);
      expect(result.route).toBe('deterministic');
      expect(result.action).toBe('create_memory');
      expect(result.response).toContain('my sister lives in London');

      const memories = await memoryRepo.list();
      expect(memories.length).toBe(1);
      expect(memories[0].content).toBe('my sister lives in London');
    });

    it('lists memories deterministically', async () => {
      await memoryRepo.create({
        memory_type: 'fact',
        content: 'I prefer morning workouts.',
      });

      const result = await router.routeAndExecute('What do you remember?', fixedNow);

      expect(result.handled).toBe(true);
      expect(result.route).toBe('deterministic');
      expect(result.action).toBe('list_memories');
      expect(result.response).toContain('I prefer morning workouts');
    });
  });

  describe('Help and Unsupported Queries', () => {
    it('answers help query deterministically without external calls', async () => {
      const result = await router.routeAndExecute('Help', fixedNow);

      expect(result.handled).toBe(true);
      expect(result.route).toBe('deterministic');
      expect(result.action).toBe('help');
      expect(result.response).toContain('local-first');
    });

    it('escalates unsupported complex questions to external AI route', async () => {
      const result = await router.routeAndExecute(
        'Explain the architectural differences between React Native and Flutter',
        fixedNow
      );

      expect(result.handled).toBe(false);
      expect(result.route).toBe('escalate_to_ai');
    });

    it('parses word-based relative durations and time-first reminder phrasings', () => {
      const threeMins = parseTargetTime('in three minutes', fixedNow);
      expect(threeMins?.getTime()).toBe(fixedNow.getTime() + 3 * 60 * 1000);

      const anHour = parseTargetTime('in an hour', fixedNow);
      expect(anHour?.getTime()).toBe(fixedNow.getTime() + 60 * 60 * 1000);

      const intent = parseReminderIntent('Remind me in three minutes on test', fixedNow);
      expect(intent).not.toBeNull();
      expect(intent?.title).toBe('test');
      expect(intent?.targetDate.getTime()).toBe(fixedNow.getTime() + 3 * 60 * 1000);

      const timeOnlyWords = parseReminderIntent('remind me in three minutes', fixedNow);
      expect(timeOnlyWords?.title).toBe('Reminder');
      expect(timeOnlyWords?.targetDate.getTime()).toBe(fixedNow.getTime() + 3 * 60 * 1000);

      const timeOnlyDigits = parseReminderIntent('remind me in 3 minutes', fixedNow);
      expect(timeOnlyDigits?.title).toBe('Reminder');
      expect(timeOnlyDigits?.targetDate.getTime()).toBe(fixedNow.getTime() + 3 * 60 * 1000);

      const noPrep = parseReminderIntent('remind me in 3 minutes test', fixedNow);
      expect(noPrep?.title).toBe('test');
      expect(noPrep?.targetDate.getTime()).toBe(fixedNow.getTime() + 3 * 60 * 1000);

      const at9Tomorrow = parseReminderIntent('Remind me at 9 PM tomorrow', fixedNow);
      expect(at9Tomorrow?.title).toBe('Reminder');
      const expectedTomorrow9Pm = new Date(fixedNow.getTime());
      expectedTomorrow9Pm.setDate(expectedTomorrow9Pm.getDate() + 1);
      expectedTomorrow9Pm.setHours(21, 0, 0, 0);
      expect(at9Tomorrow?.targetDate.getTime()).toBe(expectedTomorrow9Pm.getTime());

      const eveningNow = new Date(2026, 11, 4, 20, 2, 0, 0); // 8:02 PM local
      const timerTill830 = parseReminderIntent('I would like to have a timer till 8:30', eveningNow);
      expect(timerTill830?.title).toBe('Timer');
      const expected830Pm = new Date(2026, 11, 4, 20, 30, 0, 0);
      expect(timerTill830?.targetDate.getTime()).toBe(expected830Pm.getTime());

      // Compound durations, seconds, days, noon/midnight, weekdays
      const compound = parseTargetTime('in 1 hour and 30 minutes', fixedNow);
      expect(compound?.getTime()).toBe(fixedNow.getTime() + 90 * 60 * 1000);

      const seconds = parseTargetTime('in 30 seconds', fixedNow);
      expect(seconds?.getTime()).toBe(fixedNow.getTime() + 30 * 1000);

      const days = parseTargetTime('in 2 days', fixedNow);
      expect(days?.getTime()).toBe(fixedNow.getTime() + 2 * 86400 * 1000);

      const noon = parseTargetTime('tomorrow at noon', fixedNow);
      const expectedNoon = new Date(fixedNow.getTime());
      expectedNoon.setDate(expectedNoon.getDate() + 1);
      expectedNoon.setHours(12, 0, 0, 0);
      expect(noon?.getTime()).toBe(expectedNoon.getTime());

      const weekday = parseReminderIntent('Remind me next Monday at 9 AM to submit report', fixedNow);
      expect(weekday?.title).toBe('submit report');
      expect(weekday?.targetDate.getDay()).toBe(1);
      expect(weekday?.targetDate.getHours()).toBe(9);

      const schedWords = parseScheduleCommand('schedule Math for two hours', fixedNow.getTime());
      expect(schedWords.ok).toBe(true);
      if (schedWords.ok) {
        expect(schedWords.taskName).toBe('Math');
        expect(schedWords.targetDurationMins).toBe(120);
      }
    });

    it('supports word numbers in snooze command', async () => {
      const created = await reminderRepo.create({
        title: 'Study',
        scheduled_at: new Date(fixedNow.getTime() + 5 * 60 * 1000).toISOString(),
      });
      mockScheduler.rescheduleReminder = jest.fn().mockResolvedValue({ success: true });

      const res = await router.routeAndExecute('Snooze Study for fifteen minutes', fixedNow);
      expect(res.handled).toBe(true);
      expect(res.action).toBe('snooze_reminder');
      expect(mockScheduler.rescheduleReminder).toHaveBeenCalledWith(
        created.id,
        new Date(fixedNow.getTime() + 15 * 60 * 1000)
      );
    });

    it('handles trailing punctuation, polite prefixes, set-a-reminder, and at/in inside titles', async () => {
      const punctuated = parseReminderIntent('Can you remind me in 3 minutes.', fixedNow);
      expect(punctuated?.title).toBe('Reminder');
      expect(punctuated?.targetDate.getTime()).toBe(fixedNow.getTime() + 3 * 60 * 1000);

      const setReminder = parseReminderIntent('Set a reminder for 7 PM to take meds!', fixedNow);
      expect(setReminder?.title).toBe('take meds');
      expect(setReminder?.targetDate.getHours()).toBe(19);

      const cafe = parseReminderIntent('Remind me to meet at cafe at 5 PM', fixedNow);
      expect(cafe?.title).toBe('meet at cafe');
      expect(cafe?.targetDate.getHours()).toBe(17);

      const twentyFive = parseTargetTime('in twenty five minutes.', fixedNow);
      expect(twentyFive?.getTime()).toBe(fixedNow.getTime() + 25 * 60 * 1000);

      const halfPast = parseTargetTime('half past 8 pm', fixedNow);
      expect(halfPast?.getHours()).toBe(20);
      expect(halfPast?.getMinutes()).toBe(30);

      const quarterTo = parseTargetTime('quarter to 9 am', fixedNow);
      expect(quarterTo?.getHours()).toBe(8);
      expect(quarterTo?.getMinutes()).toBe(45);

      const oclock = parseTargetTime("9 o'clock tonight", fixedNow);
      expect(oclock?.getHours()).toBe(21);
    });

    it('supports memory without "that", forget memory, move reschedule, and cancel all reminders', async () => {
      const memSave = await router.routeAndExecute('Remember I prefer green tea.', fixedNow);
      expect(memSave.handled).toBe(true);
      expect(memSave.action).toBe('create_memory');

      const memForget = await router.routeAndExecute('Forget green tea', fixedNow);
      expect(memForget.handled).toBe(true);
      expect(memForget.action).toBe('delete_memory');

      const r1 = await reminderRepo.create({
        title: 'Gym',
        scheduled_at: new Date(fixedNow.getTime() + 60 * 60 * 1000).toISOString(),
      });
      mockScheduler.rescheduleReminder = jest.fn().mockResolvedValue({ success: true });
      const moveRes = await router.routeAndExecute('Move Gym to 8 PM', fixedNow);
      expect(moveRes.handled).toBe(true);
      expect(moveRes.action).toBe('reschedule_reminder');
      expect(mockScheduler.rescheduleReminder).toHaveBeenCalledWith(r1.id, expect.any(Date));

      const cancelAll = await router.routeAndExecute('Clear all reminders', fixedNow);
      expect(cancelAll.handled).toBe(true);
      expect(cancelAll.action).toBe('cancel_all_reminders');
      const remaining = await reminderRepo.getActiveReminders();
      expect(remaining.length).toBe(0);
    });
  });
});
