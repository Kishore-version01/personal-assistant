import { ISQLiteDatabase } from './types';

export const CURRENT_SCHEMA_VERSION = 1;

export interface Migration {
  version: number;
  description: string;
  up: (db: ISQLiteDatabase) => Promise<void>;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: 'Initial schema: local_conversations, local_messages, local_memories, local_reminders',
    up: async (db: ISQLiteDatabase) => {
      // 1. Enable foreign key enforcement
      await db.execAsync('PRAGMA foreign_keys = ON;');

      // 2. local_conversations
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS local_conversations (
          id TEXT PRIMARY KEY NOT NULL,
          title TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          metadata TEXT
        );
      `);

      // 3. local_messages
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS local_messages (
          id TEXT PRIMARY KEY NOT NULL,
          conversation_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          created_at TEXT NOT NULL,
          route TEXT,
          FOREIGN KEY (conversation_id) REFERENCES local_conversations(id) ON DELETE CASCADE
        );
      `);

      await db.execAsync(`
        CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
          ON local_messages(conversation_id, created_at);
      `);

      // 4. local_memories
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS local_memories (
          id TEXT PRIMARY KEY NOT NULL,
          memory_type TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);

      await db.execAsync(`
        CREATE INDEX IF NOT EXISTS idx_memories_type
          ON local_memories(memory_type);
      `);

      // 5. local_reminders
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS local_reminders (
          id TEXT PRIMARY KEY NOT NULL,
          title TEXT NOT NULL,
          body TEXT,
          scheduled_at TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('active', 'completed', 'cancelled', 'missed')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          notification_id TEXT,
          delivery_metadata TEXT
        );
      `);

      await db.execAsync(`
        CREATE INDEX IF NOT EXISTS idx_reminders_status_scheduled
          ON local_reminders(status, scheduled_at);
      `);
    },
  },
];

/**
 * Runs pending schema migrations sequentially in ascending version order.
 * Ensures idempotency and tracks version using PRAGMA user_version.
 */
export async function runMigrations(
  db: ISQLiteDatabase,
  targetVersion: number = CURRENT_SCHEMA_VERSION
): Promise<number> {
  // Ensure foreign keys are enabled
  await db.execAsync('PRAGMA foreign_keys = ON;');

  // Read current schema version
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
  const currentVersion = row ? Number(row.user_version) : 0;

  if (currentVersion >= targetVersion) {
    return currentVersion;
  }

  // Find migrations that need to be run
  const pending = MIGRATIONS.filter(
    (m) => m.version > currentVersion && m.version <= targetVersion
  ).sort((a, b) => a.version - b.version);

  for (const migration of pending) {
    await db.withTransactionAsync(async () => {
      await migration.up(db);
      await db.execAsync(`PRAGMA user_version = ${migration.version};`);
    });
  }

  // Verify resulting version
  const verifiedRow = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version;');
  return verifiedRow ? Number(verifiedRow.user_version) : targetVersion;
}
