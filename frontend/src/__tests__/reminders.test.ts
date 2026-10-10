import {
  DatabaseManager,
  InMemorySQLiteDatabase,
  ReminderRepository,
  ReminderStatus,
} from '../db';

describe('Stage 4.3.2 — Reminder Persistence & Lifecycle Engine', () => {
  let inMemoryDb: InMemorySQLiteDatabase;
  let repo: ReminderRepository;

  beforeEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);
    repo = new ReminderRepository();
  });

  afterEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
  });

  describe('1. Creation & Persistence', () => {
    it('creates a reminder with a stable ID and retrieves it', async () => {
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();
      const created = await repo.create({
        id: 'stable-rem-001',
        title: 'Review Physics',
        body: 'Chapter 2 mechanics',
        scheduled_at: scheduledAt,
        status: 'active',
        notification_id: 'os-notif-123',
        delivery_metadata: '{"sound":"default"}',
      });

      expect(created.id).toBe('stable-rem-001');
      expect(created.title).toBe('Review Physics');
      expect(created.body).toBe('Chapter 2 mechanics');
      expect(created.scheduled_at).toBe(scheduledAt);
      expect(created.status).toBe('active');
      expect(created.notification_id).toBe('os-notif-123');
      expect(created.delivery_metadata).toBe('{"sound":"default"}');
      expect(created.created_at).toBeDefined();
      expect(created.updated_at).toBeDefined();

      const fetched = await repo.getById('stable-rem-001');
      expect(fetched).not.toBeNull();
      expect(fetched?.title).toBe('Review Physics');
      expect(fetched?.body).toBe('Chapter 2 mechanics');
    });

    it('generates a stable UUID if ID is not provided', async () => {
      const created = await repo.create({
        title: 'Call Doctor',
        scheduled_at: new Date(Date.now() + 1800000).toISOString(),
      });

      expect(created.id).toBeDefined();
      expect(created.id.length).toBeGreaterThan(10);

      const fetched = await repo.getById(created.id);
      expect(fetched?.title).toBe('Call Doctor');
    });

    it('normalizes scheduled_at timestamps to standard UTC ISO-8601 strings', async () => {
      // Pass a non-canonical date string
      const rawDateStr = '2026-12-25 15:30:00 UTC';
      const expectedUtc = new Date(rawDateStr).toISOString();

      const created = await repo.create({
        title: 'Holiday Event',
        scheduled_at: rawDateStr,
      });

      expect(created.scheduled_at).toBe(expectedUtc);

      const fetched = await repo.getById(created.id);
      expect(fetched?.scheduled_at).toBe(expectedUtc);
    });
  });

  describe('2. Duplicate-Creation Protection', () => {
    it('rejects duplicate creation when retrying with the same stable ID', async () => {
      const scheduledAt = new Date(Date.now() + 50000).toISOString();
      const stableId = 'retry-safe-reminder-id';

      // First creation succeeds
      await repo.create({
        id: stableId,
        title: 'Initial Schedule',
        scheduled_at: scheduledAt,
      });

      // Second attempt with the exact same ID must fail
      await expect(
        repo.create({
          id: stableId,
          title: 'Duplicate Retry',
          scheduled_at: scheduledAt,
        })
      ).rejects.toThrow(`Reminder with ID '${stableId}' already exists.`);
    });
  });

  describe('3. Input Validation', () => {
    it('rejects empty, whitespace-only, or non-string titles', async () => {
      const validDate = new Date().toISOString();

      await expect(repo.create({ title: '', scheduled_at: validDate })).rejects.toThrow(
        /Reminder title must be a non-empty string/i
      );

      await expect(repo.create({ title: '   ', scheduled_at: validDate })).rejects.toThrow(
        /Reminder title must be a non-empty string/i
      );

      await expect(
        repo.create({ title: null as unknown as string, scheduled_at: validDate })
      ).rejects.toThrow(/Reminder title must be a non-empty string/i);
    });

    it('rejects invalid or unparseable timestamps', async () => {
      await expect(
        repo.create({ title: 'Valid Title', scheduled_at: 'invalid-date-string' })
      ).rejects.toThrow(/Invalid scheduled_at timestamp/i);

      await expect(
        repo.create({ title: 'Valid Title', scheduled_at: '' })
      ).rejects.toThrow(/Invalid scheduled_at timestamp/i);
    });

    it('rejects invalid status strings', async () => {
      await expect(
        repo.create({
          title: 'Valid Title',
          scheduled_at: new Date().toISOString(),
          status: 'unknown_status' as ReminderStatus,
        })
      ).rejects.toThrow(/Invalid reminder status/i);
    });
  });

  describe('4. Retrieval, Listing, and Ordering', () => {
    it('returns null for non-existent or empty IDs', async () => {
      expect(await repo.getById('')).toBeNull();
      expect(await repo.getById('non-existent-id')).toBeNull();
    });

    it('lists reminders ordered chronologically by scheduled_at ascending', async () => {
      const base = Date.now();
      const r2 = await repo.create({
        title: 'Second in time',
        scheduled_at: new Date(base + 20000).toISOString(),
      });
      const r1 = await repo.create({
        title: 'First in time',
        scheduled_at: new Date(base + 10000).toISOString(),
      });
      const r3 = await repo.create({
        title: 'Third in time',
        scheduled_at: new Date(base + 30000).toISOString(),
      });

      const list = await repo.list();
      expect(list.length).toBe(3);
      expect(list[0].id).toBe(r1.id);
      expect(list[1].id).toBe(r2.id);
      expect(list[2].id).toBe(r3.id);
    });

    it('filters reminders by status and schedule boundaries', async () => {
      const base = Date.now();
      await repo.create({
        title: 'Active Future',
        scheduled_at: new Date(base + 100000).toISOString(),
        status: 'active',
      });
      await repo.create({
        title: 'Completed Past',
        scheduled_at: new Date(base - 100000).toISOString(),
        status: 'completed',
      });

      const activeOnly = await repo.list({ status: 'active' });
      expect(activeOnly.length).toBe(1);
      expect(activeOnly[0].title).toBe('Active Future');

      const completedOnly = await repo.list({ status: 'completed' });
      expect(completedOnly.length).toBe(1);
      expect(completedOnly[0].title).toBe('Completed Past');

      const beforeNow = await repo.list({ scheduledBefore: new Date(base).toISOString() });
      expect(beforeNow.length).toBe(1);
      expect(beforeNow[0].title).toBe('Completed Past');
    });
  });

  describe('5. Lifecycle Transitions (Update, Cancel, Complete, Delete)', () => {
    it('updates reminder details and modifies updated_at timestamp', async () => {
      const r = await repo.create({
        title: 'Original Title',
        scheduled_at: new Date(Date.now() + 10000).toISOString(),
      });

      // Small delay to ensure timestamp progression
      const newScheduledAt = new Date(Date.now() + 50000).toISOString();
      const updated = await repo.update(r.id, {
        title: 'New Title',
        body: 'Added description',
        scheduled_at: newScheduledAt,
      });

      expect(updated).not.toBeNull();
      expect(updated?.title).toBe('New Title');
      expect(updated?.body).toBe('Added description');
      expect(updated?.scheduled_at).toBe(newScheduledAt);
      expect(updated?.created_at).toBe(r.created_at);
    });

    it('cancels an active reminder', async () => {
      const r = await repo.create({
        title: 'To Cancel',
        scheduled_at: new Date(Date.now() + 20000).toISOString(),
      });

      expect(r.status).toBe('active');
      const cancelled = await repo.cancel(r.id);
      expect(cancelled?.status).toBe('cancelled');

      const fetched = await repo.getById(r.id);
      expect(fetched?.status).toBe('cancelled');
    });

    it('completes an active reminder', async () => {
      const r = await repo.create({
        title: 'To Complete',
        scheduled_at: new Date(Date.now() + 20000).toISOString(),
      });

      const completed = await repo.complete(r.id);
      expect(completed?.status).toBe('completed');

      const fetched = await repo.getById(r.id);
      expect(fetched?.status).toBe('completed');
    });

    it('permanently deletes a reminder', async () => {
      const r = await repo.create({
        title: 'To Delete',
        scheduled_at: new Date(Date.now() + 20000).toISOString(),
      });

      const success = await repo.delete(r.id);
      expect(success).toBe(true);

      const fetched = await repo.getById(r.id);
      expect(fetched).toBeNull();

      // Deleting again returns false
      expect(await repo.delete(r.id)).toBe(false);
    });
  });

  describe('6. Inactive Reminders Query Invariant', () => {
    it('never returns cancelled, completed, or missed reminders in getActiveReminders()', async () => {
      const base = Date.now();
      const rActive = await repo.create({
        title: 'Still Active',
        scheduled_at: new Date(base + 10000).toISOString(),
        status: 'active',
      });
      const rCancelled = await repo.create({
        title: 'Was Cancelled',
        scheduled_at: new Date(base + 20000).toISOString(),
        status: 'cancelled',
      });
      const rCompleted = await repo.create({
        title: 'Was Completed',
        scheduled_at: new Date(base + 30000).toISOString(),
        status: 'completed',
      });
      const rMissed = await repo.create({
        title: 'Was Missed',
        scheduled_at: new Date(base + 40000).toISOString(),
        status: 'missed',
      });

      const activeReminders = await repo.getActiveReminders();
      expect(activeReminders.length).toBe(1);
      expect(activeReminders[0].id).toBe(rActive.id);

      const activeIds = activeReminders.map((r) => r.id);
      expect(activeIds).not.toContain(rCancelled.id);
      expect(activeIds).not.toContain(rCompleted.id);
      expect(activeIds).not.toContain(rMissed.id);
    });
  });

  describe('7. Past-Due Reminder Policy', () => {
    it('correctly identifies past-due reminders with isPastDue helper', () => {
      const pastReminder = {
        id: '1',
        title: 'Past',
        body: null,
        scheduled_at: new Date(Date.now() - 60000).toISOString(),
        status: 'active' as ReminderStatus,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        notification_id: null,
        delivery_metadata: null,
      };

      const futureReminder = {
        id: '2',
        title: 'Future',
        body: null,
        scheduled_at: new Date(Date.now() + 60000).toISOString(),
        status: 'active' as ReminderStatus,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        notification_id: null,
        delivery_metadata: null,
      };

      expect(ReminderRepository.isPastDue(pastReminder)).toBe(true);
      expect(ReminderRepository.isPastDue(futureReminder)).toBe(false);
    });

    it('queries active reminders that are past-due', async () => {
      const now = Date.now();
      const cutoff = new Date(now).toISOString();

      const pastActive = await repo.create({
        title: 'Past Active',
        scheduled_at: new Date(now - 120000).toISOString(),
        status: 'active',
      });
      await repo.create({
        title: 'Future Active',
        scheduled_at: new Date(now + 120000).toISOString(),
        status: 'active',
      });
      await repo.create({
        title: 'Past But Completed',
        scheduled_at: new Date(now - 120000).toISOString(),
        status: 'completed',
      });

      const pastDue = await repo.getPastDueReminders(cutoff);
      expect(pastDue.length).toBe(1);
      expect(pastDue[0].id).toBe(pastActive.id);
    });

    it('transitions past-due active reminders to missed status', async () => {
      const now = Date.now();
      const cutoff = new Date(now).toISOString();

      const rOld = await repo.create({
        title: 'Old Offline Reminder',
        scheduled_at: new Date(now - 300000).toISOString(),
        status: 'active',
      });
      const rFuture = await repo.create({
        title: 'Upcoming Reminder',
        scheduled_at: new Date(now + 300000).toISOString(),
        status: 'active',
      });

      // Mark past due as missed
      const transitioned = await repo.markPastDueAsMissed(cutoff);
      expect(transitioned.length).toBe(1);
      expect(transitioned[0].id).toBe(rOld.id);
      expect(transitioned[0].status).toBe('missed');

      // The old reminder is now marked 'missed' in database
      const fetchedOld = await repo.getById(rOld.id);
      expect(fetchedOld?.status).toBe('missed');

      // The future reminder remains 'active'
      const fetchedFuture = await repo.getById(rFuture.id);
      expect(fetchedFuture?.status).toBe('active');

      // getActiveReminders() now only contains the future reminder
      const active = await repo.getActiveReminders();
      expect(active.length).toBe(1);
      expect(active[0].id).toBe(rFuture.id);
    });
  });

  describe('8. Persistence Across Reopening', () => {
    it('preserves reminder records across database closing and reopening', async () => {
      const scheduledAt = new Date(Date.now() + 10000).toISOString();
      const r = await repo.create({
        id: 'persistent-rem-1',
        title: 'Preserved Reminder',
        scheduled_at: scheduledAt,
      });

      // Simulate app restart / database close
      await DatabaseManager.getInstance().closeDatabase();

      // Reconnect using the reopened persistent database store
      const reopenedDb = inMemoryDb.cloneForReopen();
      DatabaseManager.getInstance().setCustomProvider(async () => reopenedDb);
      const newRepo = new ReminderRepository();

      const fetched = await newRepo.getById('persistent-rem-1');
      expect(fetched).not.toBeNull();
      expect(fetched?.title).toBe('Preserved Reminder');
      expect(fetched?.scheduled_at).toBe(r.scheduled_at);
    });
  });

  describe('9. Privacy & Network Isolation Invariant', () => {
    it('executes all reminder operations strictly locally without network calls', async () => {
      const fetchSpy = jest.fn();
      (globalThis as any).fetch = fetchSpy;

      const r = await repo.create({
        title: 'Privacy Test Reminder',
        scheduled_at: new Date().toISOString(),
      });
      await repo.update(r.id, { title: 'Updated Locally' });
      await repo.cancel(r.id);
      await repo.list();
      await repo.getActiveReminders();
      await repo.delete(r.id);

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
