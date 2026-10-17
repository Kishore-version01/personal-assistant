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
  CURRENT_SCHEMA_VERSION,
  MIGRATIONS,
  runMigrations,
} from '../db/schema';
import { InMemorySQLiteDatabase } from '../db/inMemoryDatabase';
import { ReminderRepository } from '../db/repositories/reminderRepository';
import { ProposalRepository } from '../db/repositories/proposalRepository';
import { DatabaseManager } from '../db/database';
import { ProposalExecutionService } from '../services/proposalExecutionService';
import {
  assembleOccupiedIntervals,
  createReminderOccupancyAdapter,
  OccupancySources,
} from '../services/scheduling/occupancy';
import { LocalNotificationScheduler } from '../services/localScheduler';
import { ISQLiteDatabase } from '../db/types';

describe('Phase 3b - Persist Session Duration on Reminders (Migration v3)', () => {
  let inMemoryDb: InMemorySQLiteDatabase;
  let reminderRepo: ReminderRepository;
  let proposalRepo: ProposalRepository;

  beforeEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
    inMemoryDb = new InMemorySQLiteDatabase();
    DatabaseManager.getInstance().setCustomProvider(async () => inMemoryDb);
    reminderRepo = new ReminderRepository(async () => inMemoryDb);
    proposalRepo = new ProposalRepository(async () => inMemoryDb);
  });

  afterEach(async () => {
    await DatabaseManager.resetInstanceForTesting();
  });

  describe('Schema version and migration execution', () => {
    it('schema version constant is 3', () => {
      expect(CURRENT_SCHEMA_VERSION).toBe(3);
    });

    it('fresh install ends at schema version 3 with duration_mins column', async () => {
      const freshDb = new InMemorySQLiteDatabase();
      const version = await runMigrations(freshDb, CURRENT_SCHEMA_VERSION);
      expect(version).toBe(3);

      const repo = new ReminderRepository(async () => freshDb);
      const created = await repo.create({
        id: 'fresh-rem-1',
        title: 'Deep Work Session',
        scheduled_at: '2026-10-15T14:00:00.000Z',
        duration_mins: 60,
      });

      expect(created.duration_mins).toBe(60);
      const fetched = await repo.getById('fresh-rem-1');
      expect(fetched?.duration_mins).toBe(60);
    });

    it('v2 -> v3 upgrade preserves existing rows with duration null', async () => {
      const db = new InMemorySQLiteDatabase();
      // 1. Run migrations up to v2 only
      const v2Version = await runMigrations(db, 2);
      expect(v2Version).toBe(2);

      // 2. Insert existing v2 reminder without duration_mins
      await db.runAsync(
        `INSERT INTO local_reminders (
          id, title, body, scheduled_at, status, created_at, updated_at, notification_id, delivery_metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'legacy-v2-reminder',
          'Review Physics notes',
          'Chapter 4 optics',
          '2026-10-14T09:00:00.000Z',
          'active',
          '2026-10-13T09:00:00.000Z',
          '2026-10-13T09:00:00.000Z',
          'notif-123',
          '{"sound":"default"}',
        ]
      );

      // 3. Upgrade to v3
      const upgradedVersion = await runMigrations(db, 3);
      expect(upgradedVersion).toBe(3);

      // 4. Verify existing row was preserved and read returns duration_mins as null
      const repo = new ReminderRepository(async () => db);
      const fetched = await repo.getById('legacy-v2-reminder');
      expect(fetched).not.toBeNull();
      expect(fetched?.id).toBe('legacy-v2-reminder');
      expect(fetched?.title).toBe('Review Physics notes');
      expect(fetched?.body).toBe('Chapter 4 optics');
      expect(fetched?.duration_mins).toBeNull();
    });

    it('migration re-run is safe and idempotent', async () => {
      const db = new InMemorySQLiteDatabase();
      await runMigrations(db, 3);

      // Repeated run through runMigrations
      const secondRunVersion = await runMigrations(db, 3);
      expect(secondRunVersion).toBe(3);

      // Direct re-execution of migration 3 .up() with PRAGMA table_info guard check
      const migration3 = MIGRATIONS.find((m) => m.version === 3);
      expect(migration3).toBeDefined();

      let alterTableExecuted = false;
      const mockDb: ISQLiteDatabase = {
        execAsync: async (sql: string) => {
          if (sql.includes('ALTER TABLE')) {
            alterTableExecuted = true;
          }
        },
        runAsync: async () => ({ lastInsertRowId: 0, changes: 0 }),
        getFirstAsync: async () => null,
        getAllAsync: async (sql: string) => {
          if (sql.includes('PRAGMA table_info')) {
            // Simulate existing duration_mins column
            return [{ name: 'id' }, { name: 'title' }, { name: 'duration_mins' }] as any;
          }
          return [];
        },
        withTransactionAsync: async <T>(fn: () => Promise<T>) => await fn(),
      };

      await migration3!.up(mockDb);
      // Because table_info contained duration_mins, ALTER TABLE was safely skipped
      expect(alterTableExecuted).toBe(false);

      // When duration_mins is missing, ALTER TABLE is executed
      let executedOnMissing = false;
      const mockDbMissing: ISQLiteDatabase = {
        ...mockDb,
        execAsync: async (sql: string) => {
          if (sql.includes('ALTER TABLE local_reminders ADD COLUMN duration_mins INTEGER')) {
            executedOnMissing = true;
          }
        },
        getAllAsync: async () => [{ name: 'id' }, { name: 'title' }] as any,
      };

      await migration3!.up(mockDbMissing);
      expect(executedOnMissing).toBe(true);
    });
  });

  describe('ReminderRepository duration validation and persistence', () => {
    beforeEach(async () => {
      await runMigrations(inMemoryDb, 3);
    });

    it('creates reminder with valid positive integer duration', async () => {
      const created = await reminderRepo.create({
        title: 'Focus Block',
        scheduled_at: '2026-10-15T15:00:00.000Z',
        duration_mins: 45,
      });

      expect(created.duration_mins).toBe(45);
      const fetched = await reminderRepo.getById(created.id);
      expect(fetched?.duration_mins).toBe(45);
    });

    it('creates reminder with explicit null duration', async () => {
      const created = await reminderRepo.create({
        title: 'Quick reminder',
        scheduled_at: '2026-10-15T15:00:00.000Z',
        duration_mins: null,
      });

      expect(created.duration_mins).toBeNull();
      const fetched = await reminderRepo.getById(created.id);
      expect(fetched?.duration_mins).toBeNull();
    });

    it('creates reminder with omitted (undefined) duration defaulting to null', async () => {
      const created = await reminderRepo.create({
        title: 'Call Dentist',
        scheduled_at: '2026-10-15T16:00:00.000Z',
      });

      expect(created.duration_mins).toBeNull();
      const fetched = await reminderRepo.getById(created.id);
      expect(fetched?.duration_mins).toBeNull();
    });

    it('rejects invalid duration values on create', async () => {
      const base = {
        title: 'Invalid Duration Test',
        scheduled_at: '2026-10-15T10:00:00.000Z',
      };

      await expect(reminderRepo.create({ ...base, duration_mins: 0 })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.create({ ...base, duration_mins: -15 })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.create({ ...base, duration_mins: 15.5 })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.create({ ...base, duration_mins: '45' as any })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.create({ ...base, duration_mins: NaN })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.create({ ...base, duration_mins: Infinity })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.create({ ...base, duration_mins: {} as any })).rejects.toThrow(
        /Invalid duration_mins/
      );
    });

    it('rejects invalid duration values on update', async () => {
      const created = await reminderRepo.create({
        title: 'Valid Initial',
        scheduled_at: '2026-10-15T10:00:00.000Z',
        duration_mins: 30,
      });

      await expect(reminderRepo.update(created.id, { duration_mins: 0 })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.update(created.id, { duration_mins: -10 })).rejects.toThrow(
        /Invalid duration_mins/
      );
      await expect(reminderRepo.update(created.id, { duration_mins: 20.25 })).rejects.toThrow(
        /Invalid duration_mins/
      );
    });

    it('update-time and status paths preserve duration at repository level', async () => {
      const created = await reminderRepo.create({
        id: 'stable-session-1',
        title: 'Study Math',
        scheduled_at: '2026-10-15T10:00:00.000Z',
        duration_mins: 90,
      });
      expect(created.duration_mins).toBe(90);

      // 1. Reschedule / snooze path (updates scheduled_at without specifying duration_mins)
      const rescheduled = await reminderRepo.update(created.id, {
        scheduled_at: '2026-10-15T11:00:00.000Z',
      });
      expect(rescheduled?.duration_mins).toBe(90);
      expect(rescheduled?.scheduled_at).toBe('2026-10-15T11:00:00.000Z');

      const fetchedAfterResched = await reminderRepo.getById(created.id);
      expect(fetchedAfterResched?.duration_mins).toBe(90);

      // 2. Complete path
      const completed = await reminderRepo.complete(created.id);
      expect(completed?.status).toBe('completed');
      expect(completed?.duration_mins).toBe(90);

      // 3. Cancel path
      const cancelled = await reminderRepo.cancel(created.id);
      expect(cancelled?.status).toBe('cancelled');
      expect(cancelled?.duration_mins).toBe(90);

      // 4. Mark missed path
      const missed = await reminderRepo.markMissed(created.id);
      expect(missed?.status).toBe('missed');
      expect(missed?.duration_mins).toBe(90);

      // 5. markPastDueAsMissed path
      const pastReminder = await reminderRepo.create({
        id: 'past-session-1',
        title: 'Past Deep Work',
        scheduled_at: '2026-10-10T10:00:00.000Z',
        duration_mins: 120,
      });
      const markedList = await reminderRepo.markPastDueAsMissed(new Date().toISOString());
      expect(markedList.some((r) => r.id === 'past-session-1')).toBe(true);

      const fetchedPast = await reminderRepo.getById('past-session-1');
      expect(fetchedPast?.status).toBe('missed');
      expect(fetchedPast?.duration_mins).toBe(120);
    });

    it('list and getActiveReminders return duration_mins accurately', async () => {
      await reminderRepo.create({
        title: 'Reminder 1',
        scheduled_at: '2026-10-15T10:00:00.000Z',
        duration_mins: 30,
      });
      await reminderRepo.create({
        title: 'Reminder 2',
        scheduled_at: '2026-10-15T11:00:00.000Z',
        duration_mins: null,
      });

      const list = await reminderRepo.list();
      expect(list.length).toBe(2);
      expect(list[0].duration_mins).toBe(30);
      expect(list[1].duration_mins).toBeNull();

      const active = await reminderRepo.getActiveReminders();
      expect(active.length).toBe(2);
      expect(active[0].duration_mins).toBe(30);
      expect(active[1].duration_mins).toBeNull();
    });
  });

  describe('ProposalExecutionService duration persistence and collision enforcement', () => {
    let mockScheduler: LocalNotificationScheduler;
    let executionService: ProposalExecutionService;

    beforeEach(async () => {
      await runMigrations(inMemoryDb, 3);
      mockScheduler = {
        scheduleReminder: jest.fn().mockResolvedValue({
          success: true,
          notificationId: 'os-notif-xyz',
        }),
        cancelReminderNotification: jest.fn().mockResolvedValue(true),
        getScheduledNotification: jest.fn().mockResolvedValue(null),
        getAllScheduledOsNotifications: jest.fn().mockResolvedValue([]),
      } as unknown as LocalNotificationScheduler;

      executionService = new ProposalExecutionService(
        proposalRepo,
        reminderRepo,
        mockScheduler
      );
    });

    it('execution persists duration for create_scheduled_session and null for create_reminder', async () => {
      // 1. Create a conversation
      await inMemoryDb.runAsync(
        'INSERT INTO local_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
        ['conv-1', 'Plan Day', new Date().toISOString(), new Date().toISOString()]
      );

      // 2. Proposal with both a session (with duration) and a reminder (without duration)
      const proposal = await proposalRepo.create({
        conversation_id: 'conv-1',
        proposal_type: 'schedule',
        title: 'Schedule Study & Reminder',
        description: 'Two actions: one session, one reminder',
        status: 'pending_approval',
        proposed_actions: [
          {
            id: 'action-session-1',
            action_type: 'create_scheduled_session',
            title: 'Math Study Session',
            scheduled_at: '2026-10-15T09:00:00.000Z',
            duration_mins: 75,
            delivery_method: 'local',
          },
          {
            id: 'action-reminder-1',
            action_type: 'create_reminder',
            title: 'Call Parents',
            scheduled_at: '2026-10-15T12:00:00.000Z',
            duration_mins: 20, // Even if set on action, plain reminder must persist null duration
            delivery_method: 'local',
          },
        ],
      });

      const result = await executionService.approveAndExecute(proposal.id, proposal.version);
      expect(result.success).toBe(true);

      // Verify persisted session reminder has duration_mins = 75
      const sessionReminder = await reminderRepo.getById('action-session-1');
      expect(sessionReminder).not.toBeNull();
      expect(sessionReminder?.duration_mins).toBe(75);

      // Verify persisted plain reminder has duration_mins = null
      const plainReminder = await reminderRepo.getById('action-reminder-1');
      expect(plainReminder).not.toBeNull();
      expect(plainReminder?.duration_mins).toBeNull();
    });

    it('re-execution is idempotent when duration and parameters match', async () => {
      await inMemoryDb.runAsync(
        'INSERT INTO local_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
        ['conv-1', 'Plan Day', new Date().toISOString(), new Date().toISOString()]
      );

      // Pre-persist reminder with matching duration
      await reminderRepo.create({
        id: 'action-idem-1',
        title: 'Team Standup',
        scheduled_at: '2026-10-15T09:30:00.000Z',
        duration_mins: 30,
      });

      const proposal = await proposalRepo.create({
        conversation_id: 'conv-1',
        proposal_type: 'schedule',
        title: 'Morning Meeting',
        description: 'Standup session',
        status: 'pending_approval',
        proposed_actions: [
          {
            id: 'action-idem-1',
            action_type: 'create_scheduled_session',
            title: 'Team Standup',
            scheduled_at: '2026-10-15T09:30:00.000Z',
            duration_mins: 30,
            delivery_method: 'local',
          },
        ],
      });

      const result = await executionService.approveAndExecute(proposal.id, proposal.version);
      expect(result.success).toBe(true);

      const fetched = await reminderRepo.getById('action-idem-1');
      expect(fetched?.duration_mins).toBe(30);
    });

    it('detects collision on differing duration between session and existing row', async () => {
      await inMemoryDb.runAsync(
        'INSERT INTO local_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
        ['conv-1', 'Plan Day', new Date().toISOString(), new Date().toISOString()]
      );

      // Pre-persist reminder with duration 30
      await reminderRepo.create({
        id: 'action-col-1',
        title: 'Team Sync',
        scheduled_at: '2026-10-15T10:00:00.000Z',
        duration_mins: 30,
      });

      // Proposal attempts to execute with duration 45 on same ID
      const proposal = await proposalRepo.create({
        conversation_id: 'conv-1',
        proposal_type: 'schedule',
        title: 'Differing Duration Proposal',
        description: 'Try to overwrite 30 with 45',
        status: 'pending_approval',
        proposed_actions: [
          {
            id: 'action-col-1',
            action_type: 'create_scheduled_session',
            title: 'Team Sync',
            scheduled_at: '2026-10-15T10:00:00.000Z',
            duration_mins: 45,
            delivery_method: 'local',
          },
        ],
      });

      await expect(
        executionService.approveAndExecute(proposal.id, proposal.version)
      ).rejects.toThrow(/Reminder collision.*duration_mins/);
    });

    it('detects collision when existing reminder has duration null but action specifies duration', async () => {
      await inMemoryDb.runAsync(
        'INSERT INTO local_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
        ['conv-1', 'Plan Day', new Date().toISOString(), new Date().toISOString()]
      );

      // Pre-persist reminder with null duration
      await reminderRepo.create({
        id: 'action-col-2',
        title: 'Office Hours',
        scheduled_at: '2026-10-15T11:00:00.000Z',
        duration_mins: null,
      });

      const proposal = await proposalRepo.create({
        conversation_id: 'conv-1',
        proposal_type: 'schedule',
        title: 'Office Hours Session',
        description: 'Schedule session with duration 60',
        status: 'pending_approval',
        proposed_actions: [
          {
            id: 'action-col-2',
            action_type: 'create_scheduled_session',
            title: 'Office Hours',
            scheduled_at: '2026-10-15T11:00:00.000Z',
            duration_mins: 60,
            delivery_method: 'local',
          },
        ],
      });

      await expect(
        executionService.approveAndExecute(proposal.id, proposal.version)
      ).rejects.toThrow(/Reminder collision.*duration_mins/);
    });

    it('retryFailedProposal enforces duration collision check during retry', async () => {
      await inMemoryDb.runAsync(
        'INSERT INTO local_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)',
        ['conv-1', 'Plan Day', new Date().toISOString(), new Date().toISOString()]
      );

      // Pre-persist reminder with duration 30
      await reminderRepo.create({
        id: 'action-retry-1',
        title: 'Sprint Planning',
        scheduled_at: '2026-10-15T14:00:00.000Z',
        duration_mins: 30,
      });

      // Failed proposal with action specifying duration 60
      const proposal = await proposalRepo.create({
        conversation_id: 'conv-1',
        proposal_type: 'schedule',
        title: 'Sprint Planning',
        description: 'Sprint planning session',
        status: 'pending_approval',
        proposed_actions: [
          {
            id: 'action-retry-1',
            action_type: 'create_scheduled_session',
            title: 'Sprint Planning',
            scheduled_at: '2026-10-15T14:00:00.000Z',
            duration_mins: 60,
            delivery_method: 'local',
          },
        ],
      });

      // Transition pending_approval -> approved -> executing -> failed
      await proposalRepo.transitionStatus(proposal.id, 'pending_approval', 'approved', proposal.version);
      await proposalRepo.transitionStatus(proposal.id, 'approved', 'executing', proposal.version);
      await proposalRepo.transitionStatus(proposal.id, 'executing', 'failed', proposal.version, {
        execution_status: 'partial_failure',
      });

      await expect(executionService.retryFailedProposal(proposal.id)).rejects.toThrow(
        /Reminder collision.*duration_mins/
      );
    });
  });

  describe('Occupancy assembly with duration_mins', () => {
    beforeEach(async () => {
      await runMigrations(inMemoryDb, 3);
    });

    it('occupancy block length uses duration_mins when present and defaults to 15m when null', async () => {
      // Create a session reminder with 45 mins duration
      await reminderRepo.create({
        id: 'session-45',
        title: 'Chemistry Lab',
        scheduled_at: '2026-10-15T10:00:00.000Z',
        duration_mins: 45,
      });

      // Create a plain reminder without duration (null)
      await reminderRepo.create({
        id: 'reminder-null',
        title: 'Submit Homework',
        scheduled_at: '2026-10-15T11:00:00.000Z',
        duration_mins: null,
      });

      const adapter = createReminderOccupancyAdapter(reminderRepo);
      const activeItems = await adapter();

      expect(activeItems.length).toBe(2);
      expect(activeItems.find((i) => i.id === 'session-45')?.duration_mins).toBe(45);
      expect(activeItems.find((i) => i.id === 'reminder-null')?.duration_mins).toBeUndefined();

      const sources: OccupancySources = {
        listActiveReminders: adapter,
        listOpenProposals: async () => [],
      };

      const planningStart = Date.parse('2026-10-15T09:00:00.000Z');
      const planningEnd = Date.parse('2026-10-15T13:00:00.000Z');

      const result = await assembleOccupiedIntervals(sources, planningStart, planningEnd);
      expect(result.unparseableCount).toBe(0);
      expect(result.intervals.length).toBe(2);

      // Session interval: 45 minutes (10:00 - 10:45)
      const sessionInterval = result.intervals.find((i) => i.label === 'Chemistry Lab');
      expect(sessionInterval).toBeDefined();
      expect(sessionInterval!.endMs - sessionInterval!.startMs).toBe(45 * 60 * 1000);

      // Reminder interval: 15 minutes default (11:00 - 11:15)
      const reminderInterval = result.intervals.find((i) => i.label === 'Submit Homework');
      expect(reminderInterval).toBeDefined();
      expect(reminderInterval!.endMs - reminderInterval!.startMs).toBe(15 * 60 * 1000);
    });
  });
});
