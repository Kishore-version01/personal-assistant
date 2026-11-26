import { Platform } from 'react-native';
import { ISQLiteDatabase } from './types';
import { runMigrations, CURRENT_SCHEMA_VERSION } from './schema';
import { InMemorySQLiteDatabase } from './inMemoryDatabase';

export const DEFAULT_DATABASE_NAME = 'personal_assistant.db';

export type DatabaseProvider = (databaseName: string) => Promise<ISQLiteDatabase>;

/**
 * UUID v4 generator utility with cross-platform fallback.
 */
export function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Default provider using expo-sqlite's openDatabaseAsync.
 * Uses lazy dynamic import to prevent native binary load crashes during testing in Node.
 */
async function defaultExpoSQLiteProvider(databaseName: string): Promise<ISQLiteDatabase> {
  // Web Fallback: wa-sqlite in expo-sqlite web worker requires wasm asset bundling which is often
  // unavailable in web preview mode. Fall back to in-memory database on web for seamless execution.
  if (Platform.OS === 'web') {
    return new InMemorySQLiteDatabase();
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const SQLite = require('expo-sqlite');
  if (typeof SQLite.openDatabaseAsync !== 'function') {
    throw new Error('expo-sqlite openDatabaseAsync is not available in the current environment');
  }
  return await SQLite.openDatabaseAsync(databaseName);
}

/**
 * DatabaseManager: Coordinated singleton managing local SQLite connection, migrations,
 * concurrency serialization, and database lifecycle.
 *
 * ARCHITECTURAL SECURITY AND ENCRYPTION INVARIANT:
 * 1. Data Stored Locally: Conversations, messages, memories, and reminders are stored
 *    strictly on-device in this local SQLite database. No network requests are made.
 * 2. Data Encryption at Rest Status:
 *    - In standard Expo Go, expo-sqlite does NOT provide native SQLCipher encryption.
 *    - Database files are protected by native OS application sandboxing (/data/data/<app> on
 *      Android and Library/Application Support on iOS).
 *    - DO NOT claim this SQLite database is encrypted with SQLCipher in Expo Go.
 *    - Secrets (Gemini API key, Cloud API key, push token) MUST REMAIN in SecureCredentialStore
 *      (expo-secure-store) and NEVER stored in this database.
 * 3. Future Upgrade Path:
 *    - Because all database operations go through the ISQLiteDatabase interface,
 *      native SQLCipher (or an encrypted native driver) can be plugged into this manager
 *      in a custom development build without altering any repository logic.
 */
export class DatabaseManager {
  private static instance: DatabaseManager | null = null;

  private db: ISQLiteDatabase | null = null;
  private initPromise: Promise<ISQLiteDatabase> | null = null;
  private customProvider: DatabaseProvider | null = null;
  private dbName: string = DEFAULT_DATABASE_NAME;

  private constructor() {}

  public static getInstance(): DatabaseManager {
    if (!DatabaseManager.instance) {
      DatabaseManager.instance = new DatabaseManager();
    }
    return DatabaseManager.instance;
  }

  /**
   * Overrides the underlying database provider (used for test doubles or custom native encryption).
   */
  public setCustomProvider(provider: DatabaseProvider | null): void {
    this.customProvider = provider;
  }

  /**
   * Configures the target database name.
   */
  public setDatabaseName(name: string): void {
    if (this.db) {
      throw new Error('Cannot change database name while an active database connection is open');
    }
    this.dbName = name;
  }

  /**
   * Initializes and returns the local SQLite database.
   * Concurrently safe: multiple simultaneous callers await the same in-flight initialization.
   */
  public async getDatabase(): Promise<ISQLiteDatabase> {
    if (this.db) {
      return this.db;
    }

    if (this.initPromise) {
      return await this.initPromise;
    }

    this.initPromise = (async () => {
      try {
        const provider = this.customProvider ?? defaultExpoSQLiteProvider;
        const database = await provider(this.dbName);

        // Run migrations and enforce foreign key constraints
        await runMigrations(database, CURRENT_SCHEMA_VERSION);

        this.db = database;
        return database;
      } finally {
        this.initPromise = null;
      }
    })();

    return await this.initPromise;
  }

  /**
   * Checks whether the database connection is currently initialized.
   */
  public isInitialized(): boolean {
    return this.db !== null;
  }

  /**
   * Closes the active database connection and resets the singleton state.
   */
  public async closeDatabase(): Promise<void> {
    if (this.db) {
      if (typeof this.db.closeAsync === 'function') {
        try {
          await this.db.closeAsync();
        } catch {
          // Ignore error on close
        }
      }
      this.db = null;
    }
    this.initPromise = null;
  }

  /**
   * Resets singleton instance for test isolation.
   */
  public static async resetInstanceForTesting(): Promise<void> {
    if (DatabaseManager.instance) {
      await DatabaseManager.instance.closeDatabase();
      DatabaseManager.instance = null;
    }
  }
}

/**
 * Convenient accessor to get the initialized database.
 */
export async function getDatabase(): Promise<ISQLiteDatabase> {
  return await DatabaseManager.getInstance().getDatabase();
}
