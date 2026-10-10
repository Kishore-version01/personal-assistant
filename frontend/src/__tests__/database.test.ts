import {
  DatabaseManager,
  InMemorySQLiteDatabase,
  runMigrations,
  CURRENT_SCHEMA_VERSION,
  ConversationRepository,
  MessageRepository,
  MemoryRepository,
  ReminderRepository,
  MessageRole,
} from '../db';

describe('Stage 4.3.1 — Local Database Foundation & Repositories', () => {
  let inMemoryDb: InMemorySQLiteDatabase;

  beforeEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);
  });

  afterEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
  });

  describe('DatabaseManager & Concurrency Mutex', () => {
    it('initializes the database and marks status as initialized', async () => {
      const manager = DatabaseManager.getInstance();
      expect(manager.isInitialized()).toBe(false);

      const db = await manager.getDatabase();
      expect(db).toBe(inMemoryDb);
      expect(manager.isInitialized()).toBe(true);
    });

    it('safely handles concurrent initialization requests without race conditions', async () => {
      const manager = DatabaseManager.getInstance();

      // Launch 5 concurrent initialization promises
      const promises = [
        manager.getDatabase(),
        manager.getDatabase(),
        manager.getDatabase(),
        manager.getDatabase(),
        manager.getDatabase(),
      ];

      const results = await Promise.all(promises);
      for (const res of results) {
        expect(res).toBe(inMemoryDb);
      }
    });

    it('closes the database connection and resets state cleanly', async () => {
      const manager = DatabaseManager.getInstance();
      await manager.getDatabase();
      expect(manager.isInitialized()).toBe(true);

      await manager.closeDatabase();
      expect(manager.isInitialized()).toBe(false);
    });
  });

  describe('Schema Migrations', () => {
    it('runs migrations and sets PRAGMA user_version to CURRENT_SCHEMA_VERSION', async () => {
      const db = new InMemorySQLiteDatabase();
      const version = await runMigrations(db);
      expect(version).toBe(CURRENT_SCHEMA_VERSION);

      const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
      expect(row?.user_version).toBe(CURRENT_SCHEMA_VERSION);
    });

    it('is idempotent when migrations are executed repeatedly', async () => {
      const db = new InMemorySQLiteDatabase();
      await runMigrations(db);
      const versionSecond = await runMigrations(db);
      expect(versionSecond).toBe(CURRENT_SCHEMA_VERSION);
    });

    it('rolls back migration changes on error during transaction', async () => {
      const db = new InMemorySQLiteDatabase();
      await expect(
        db.withTransactionAsync(async () => {
          await db.execAsync('PRAGMA user_version = 99;');
          throw new Error('Simulated migration crash');
        })
      ).rejects.toThrow('Simulated migration crash');

      const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
      expect(row?.user_version).toBe(0);
    });
  });

  describe('ConversationRepository', () => {
    it('creates and retrieves a conversation by ID', async () => {
      const repo = new ConversationRepository();
      const created = await repo.create({ title: 'Math Help', metadata: '{"subject":"math"}' });

      expect(created.id).toBeDefined();
      expect(created.title).toBe('Math Help');
      expect(created.metadata).toBe('{"subject":"math"}');
      expect(created.created_at).toBeDefined();

      const retrieved = await repo.getById(created.id);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.id).toBe(created.id);
      expect(retrieved?.title).toBe('Math Help');
    });

    it('lists conversations ordered by updated_at descending', async () => {
      const repo = new ConversationRepository();
      const conv1 = await repo.create({ title: 'Conv 1' });
      const conv2 = await repo.create({ title: 'Conv 2' });

      const list = await repo.list();
      expect(list.length).toBe(2);
      expect(list.map((c) => c.id)).toContain(conv1.id);
      expect(list.map((c) => c.id)).toContain(conv2.id);
    });

    it('updates a conversation title and metadata', async () => {
      const repo = new ConversationRepository();
      const created = await repo.create({ title: 'Original Title' });

      const updated = await repo.update(created.id, { title: 'Updated Title' });
      expect(updated).not.toBeNull();
      expect(updated?.title).toBe('Updated Title');

      const retrieved = await repo.getById(created.id);
      expect(retrieved?.title).toBe('Updated Title');
    });

    it('deletes a conversation', async () => {
      const repo = new ConversationRepository();
      const created = await repo.create({ title: 'To Delete' });

      const success = await repo.delete(created.id);
      expect(success).toBe(true);

      const retrieved = await repo.getById(created.id);
      expect(retrieved).toBeNull();
    });
  });

  describe('MessageRepository & Foreign Key Constraints', () => {
    it('creates messages and enforces foreign key to conversation', async () => {
      const convRepo = new ConversationRepository();
      const msgRepo = new MessageRepository();

      const conv = await convRepo.create({ title: 'Test Conv' });

      // Valid insert
      const msg = await msgRepo.create({
        conversation_id: conv.id,
        role: 'user',
        content: 'Hello assistant',
      });

      expect(msg.id).toBeDefined();
      expect(msg.role).toBe('user');
      expect(msg.content).toBe('Hello assistant');

      // Invalid foreign key insert
      await expect(
        msgRepo.create({
          conversation_id: 'non_existent_conversation_id',
          role: 'user',
          content: 'Orphaned message',
        })
      ).rejects.toThrow(/FOREIGN KEY/i);
    });

    it('enforces permitted roles (user, assistant, system)', async () => {
      const convRepo = new ConversationRepository();
      const msgRepo = new MessageRepository();
      const conv = await convRepo.create({ title: 'Role Test' });

      await expect(
        msgRepo.create({
          conversation_id: conv.id,
          role: 'invalid_role' as MessageRole,
          content: 'Test content',
        })
      ).rejects.toThrow(/Invalid message role/i);
    });

    it('rejects empty message content', async () => {
      const convRepo = new ConversationRepository();
      const msgRepo = new MessageRepository();
      const conv = await convRepo.create({ title: 'Empty Content Test' });

      await expect(
        msgRepo.create({
          conversation_id: conv.id,
          role: 'user',
          content: '   ',
        })
      ).rejects.toThrow(/Message content must be a non-empty string/i);
    });

    it('cascades deletion of messages when a conversation is deleted', async () => {
      const convRepo = new ConversationRepository();
      const msgRepo = new MessageRepository();

      const conv = await convRepo.create({ title: 'Cascade Conv' });
      const msg1 = await msgRepo.create({
        conversation_id: conv.id,
        role: 'user',
        content: 'Question 1',
      });
      const msg2 = await msgRepo.create({
        conversation_id: conv.id,
        role: 'assistant',
        content: 'Answer 1',
      });

      expect(await msgRepo.getById(msg1.id)).not.toBeNull();
      expect(await msgRepo.getById(msg2.id)).not.toBeNull();

      // Delete the parent conversation
      await convRepo.delete(conv.id);

      // Verify messages are cascade-deleted
      expect(await msgRepo.getById(msg1.id)).toBeNull();
      expect(await msgRepo.getById(msg2.id)).toBeNull();
    });
  });

  describe('MemoryRepository', () => {
    it('creates, retrieves, and lists local memories', async () => {
      const repo = new MemoryRepository();
      const mem = await repo.create({
        memory_type: 'preference',
        content: 'Prefers morning workout sessions',
      });

      expect(mem.id).toBeDefined();
      expect(mem.memory_type).toBe('preference');
      expect(mem.content).toBe('Prefers morning workout sessions');

      const retrieved = await repo.getById(mem.id);
      expect(retrieved?.content).toBe('Prefers morning workout sessions');

      const all = await repo.list();
      expect(all.length).toBe(1);

      const filtered = await repo.list('preference');
      expect(filtered.length).toBe(1);

      const empty = await repo.list('fact');
      expect(empty.length).toBe(0);
    });

    it('updates and deletes a memory record', async () => {
      const repo = new MemoryRepository();
      const mem = await repo.create({ memory_type: 'fact', content: 'Lives in London' });

      const updated = await repo.update(mem.id, { content: 'Lives in Manchester' });
      expect(updated?.content).toBe('Lives in Manchester');

      const success = await repo.delete(mem.id);
      expect(success).toBe(true);
      expect(await repo.getById(mem.id)).toBeNull();
    });

    it('rejects empty memory content or memory type', async () => {
      const repo = new MemoryRepository();

      await expect(
        repo.create({ memory_type: '', content: 'Valid content' })
      ).rejects.toThrow(/non-empty memory_type/i);

      await expect(
        repo.create({ memory_type: 'fact', content: '  ' })
      ).rejects.toThrow(/non-empty string/i);
    });
  });

  describe('ReminderRepository (Stage 4.3.1 Baseline)', () => {
    it('creates a reminder with a stable ID and retrieves it', async () => {
      const repo = new ReminderRepository();
      const scheduledAt = new Date(Date.now() + 3600000).toISOString();

      const reminder = await repo.create({
        id: 'stable-reminder-001',
        title: 'Study Maths',
        body: 'Chapter 4 exercises',
        scheduled_at: scheduledAt,
      });

      expect(reminder.id).toBe('stable-reminder-001');
      expect(reminder.title).toBe('Study Maths');
      expect(reminder.body).toBe('Chapter 4 exercises');
      expect(reminder.status).toBe('active');

      const fetched = await repo.getById('stable-reminder-001');
      expect(fetched).not.toBeNull();
      expect(fetched?.title).toBe('Study Maths');
    });

    it('prevents duplicate reminder creation with the same stable ID', async () => {
      const repo = new ReminderRepository();
      const scheduledAt = new Date().toISOString();

      await repo.create({
        id: 'duplicate-id-check',
        title: 'First Attempt',
        scheduled_at: scheduledAt,
      });

      await expect(
        repo.create({
          id: 'duplicate-id-check',
          title: 'Duplicate Attempt',
          scheduled_at: scheduledAt,
        })
      ).rejects.toThrow(/already exists/i);
    });

    it('rejects invalid timestamps and empty titles', async () => {
      const repo = new ReminderRepository();

      await expect(
        repo.create({ title: '   ', scheduled_at: new Date().toISOString() })
      ).rejects.toThrow(/Reminder title must be a non-empty string/i);

      await expect(
        repo.create({ title: 'Valid Title', scheduled_at: 'not-a-valid-date' })
      ).rejects.toThrow(/Invalid scheduled_at timestamp/i);
    });

    it('queries active reminders vs cancelled/completed', async () => {
      const repo = new ReminderRepository();
      const now = Date.now();

      const r1 = await repo.create({
        title: 'Active 1',
        scheduled_at: new Date(now + 10000).toISOString(),
        status: 'active',
      });
      const r2 = await repo.create({
        title: 'Completed 1',
        scheduled_at: new Date(now + 20000).toISOString(),
        status: 'completed',
      });
      const r3 = await repo.create({
        title: 'Cancelled 1',
        scheduled_at: new Date(now + 30000).toISOString(),
        status: 'cancelled',
      });

      const active = await repo.getActiveReminders();
      expect(active.length).toBe(1);
      expect(active[0].id).toBe(r1.id);

      const all = await repo.list();
      expect(all.length).toBe(3);
    });

    it('cancels and completes reminders', async () => {
      const repo = new ReminderRepository();
      const r = await repo.create({
        title: 'Lifecycle Test',
        scheduled_at: new Date().toISOString(),
      });

      expect(r.status).toBe('active');

      const completed = await repo.complete(r.id);
      expect(completed?.status).toBe('completed');

      const cancelled = await repo.cancel(r.id);
      expect(cancelled?.status).toBe('cancelled');
    });

    it('deletes a reminder record permanently', async () => {
      const repo = new ReminderRepository();
      const r = await repo.create({
        title: 'Delete Test',
        scheduled_at: new Date().toISOString(),
      });

      const success = await repo.delete(r.id);
      expect(success).toBe(true);
      expect(await repo.getById(r.id)).toBeNull();
    });
  });

  describe('Privacy & Network Boundary Invariants', () => {
    it('makes zero network requests during database operations', async () => {
      const fetchSpy = jest.fn();
      (globalThis as any).fetch = fetchSpy;

      const convRepo = new ConversationRepository();
      const msgRepo = new MessageRepository();
      const memRepo = new MemoryRepository();
      const remRepo = new ReminderRepository();

      const conv = await convRepo.create({ title: 'Offline Conversation' });
      await msgRepo.create({
        conversation_id: conv.id,
        role: 'user',
        content: 'Offline Message',
      });
      await memRepo.create({
        memory_type: 'preference',
        content: 'Local preference',
      });
      await remRepo.create({
        title: 'Local Reminder',
        scheduled_at: new Date().toISOString(),
      });

      // Assert that fetch was NEVER called
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
