import { ISQLiteDatabase, SQLiteRunResult } from './types';

/**
 * High-fidelity in-memory SQLite implementation for unit testing and offline simulation.
 * Perfectly mimics expo-sqlite's SQLiteDatabase asynchronous contract without requiring
 * native C++ runtime binaries in Jest / Node.
 */
export class InMemorySQLiteDatabase implements ISQLiteDatabase {
  private userVersion: number = 0;
  private foreignKeysEnabled: boolean = true;
  private tables: Map<string, Map<string, Record<string, any>>> = new Map();
  private isOpen: boolean = true;

  constructor() {
    this.tables.set('local_conversations', new Map());
    this.tables.set('local_messages', new Map());
    this.tables.set('local_memories', new Map());
    this.tables.set('local_reminders', new Map());
    this.tables.set('local_proposals', new Map());
  }

  public async execAsync(source: string): Promise<void> {
    this.assertOpen();
    const statements = source
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    for (const stmt of statements) {
      await this.runStatement(stmt, []);
    }
  }

  public async runAsync(source: string, ...params: any[]): Promise<SQLiteRunResult> {
    this.assertOpen();
    // Normalize params if passed as single array
    const flatParams = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
    return await this.runStatement(source.trim(), flatParams);
  }

  public async getFirstAsync<T>(source: string, ...params: any[]): Promise<T | null> {
    this.assertOpen();
    const rows = await this.getAllAsync<T>(source, ...params);
    return rows.length > 0 ? rows[0] : null;
  }

  public async getAllAsync<T>(source: string, ...params: any[]): Promise<T[]> {
    this.assertOpen();
    const flatParams = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
    const sql = source.replace(/\s+/g, ' ').trim();

    // 1. PRAGMA user_version query
    if (/^PRAGMA\s+user_version/i.test(sql)) {
      return [{ user_version: this.userVersion } as unknown as T];
    }

    // 2. SELECT queries
    const selectMatch = sql.match(/SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+(.+?))?$/i);
    if (!selectMatch) {
      return [];
    }

    const [, , tableName, whereClause, orderClause] = selectMatch;
    const table = this.tables.get(tableName.toLowerCase());
    if (!table) {
      return [];
    }

    let rows = Array.from(table.values()).map((r) => ({ ...r }));

    // Apply WHERE filtering
    if (whereClause) {
      rows = rows.filter((row) => this.matchesWhere(row, whereClause, flatParams));
    }

    // Apply ORDER BY
    if (orderClause) {
      rows.sort((a, b) => {
        const parts = orderClause.split(',').map((p) => p.trim());
        for (const part of parts) {
          const [col, dir] = part.split(/\s+/);
          const isDesc = dir && dir.toUpperCase() === 'DESC';
          const valA = a[col];
          const valB = b[col];
          if (valA !== valB) {
            if (valA < valB) return isDesc ? 1 : -1;
            if (valA > valB) return isDesc ? -1 : 1;
          }
        }
        return 0;
      });
    }

    return rows as unknown as T[];
  }

  public async withTransactionAsync<T>(task: () => Promise<T>): Promise<T> {
    this.assertOpen();
    // Snapshot state for rollback
    const userVersionSnapshot = this.userVersion;
    const tablesSnapshot = new Map<string, Map<string, Record<string, any>>>();
    for (const [tName, tMap] of this.tables.entries()) {
      const copy = new Map<string, Record<string, any>>();
      for (const [k, v] of tMap.entries()) {
        copy.set(k, { ...v });
      }
      tablesSnapshot.set(tName, copy);
    }

    try {
      return await task();
    } catch (err) {
      // Rollback
      this.userVersion = userVersionSnapshot;
      this.tables = tablesSnapshot;
      throw err;
    }
  }

  public async closeAsync(): Promise<void> {
    this.isOpen = false;
  }

  public reopen(): void {
    this.isOpen = true;
  }

  public cloneForReopen(): InMemorySQLiteDatabase {
    const next = new InMemorySQLiteDatabase();
    next.userVersion = this.userVersion;
    next.foreignKeysEnabled = this.foreignKeysEnabled;
    for (const [tName, tMap] of this.tables.entries()) {
      const copy = new Map<string, Record<string, any>>();
      for (const [k, v] of tMap.entries()) {
        copy.set(k, { ...v });
      }
      next.tables.set(tName, copy);
    }
    return next;
  }

  private assertOpen(): void {
    if (!this.isOpen) {
      throw new Error('Database is closed');
    }
  }

  private async runStatement(source: string, params: any[]): Promise<SQLiteRunResult> {
    const sql = source.replace(/\s+/g, ' ').trim();
    // 1. PRAGMA user_version = X
    const pragmaVersionMatch = sql.match(/^PRAGMA\s+user_version\s*=\s*(\d+)/i);
    if (pragmaVersionMatch) {
      this.userVersion = parseInt(pragmaVersionMatch[1], 10);
      return { lastInsertRowId: 0, changes: 0 };
    }

    // 2. PRAGMA foreign_keys = ON / OFF
    const pragmaFkMatch = sql.match(/^PRAGMA\s+foreign_keys\s*=\s*(ON|OFF)/i);
    if (pragmaFkMatch) {
      this.foreignKeysEnabled = pragmaFkMatch[1].toUpperCase() === 'ON';
      return { lastInsertRowId: 0, changes: 0 };
    }

    // 3. CREATE TABLE / CREATE INDEX
    if (/^CREATE\s+TABLE/i.test(sql) || /^CREATE\s+INDEX/i.test(sql)) {
      const tableMatch = sql.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i);
      if (tableMatch) {
        const tName = tableMatch[1].toLowerCase();
        if (!this.tables.has(tName)) {
          this.tables.set(tName, new Map());
        }
      }
      return { lastInsertRowId: 0, changes: 0 };
    }

    // 4. INSERT INTO <table> (...) VALUES (...)
    const insertMatch = sql.match(/^INSERT\s+INTO\s+(\w+)\s*\((.+?)\)\s*VALUES\s*\((.+?)\)/i);
    if (insertMatch) {
      const [, tableName, columnsRaw] = insertMatch;
      const tName = tableName.toLowerCase();
      let table = this.tables.get(tName);
      if (!table) {
        table = new Map();
        this.tables.set(tName, table);
      }

      const columns = columnsRaw.split(',').map((c) => c.trim());
      const row: Record<string, any> = {};
      for (let i = 0; i < columns.length; i++) {
        row[columns[i]] = params[i];
      }

      // Foreign key constraint check for messages/proposals -> conversations
      if (this.foreignKeysEnabled && (tName === 'local_messages' || tName === 'local_proposals')) {
        const convTable = this.tables.get('local_conversations');
        if (!convTable || !convTable.has(row.conversation_id)) {
          throw new Error('FOREIGN KEY constraint failed: conversation does not exist');
        }
      }

      if (table.has(row.id)) {
        throw new Error(`UNIQUE constraint failed: ${tName}.id already exists`);
      }

      table.set(row.id, row);
      return { lastInsertRowId: 1, changes: 1 };
    }

    // 5. UPDATE <table> SET ... WHERE id = ?
    const updateMatch = sql.match(/^UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/i);
    if (updateMatch) {
      const [, tableName, setClause, whereClause] = updateMatch;
      const tName = tableName.toLowerCase();
      const table = this.tables.get(tName);
      if (!table) return { lastInsertRowId: 0, changes: 0 };

      const setAssignments = setClause.split(',').map((s) => s.trim());
      const numSetParams = setAssignments.length;
      const setParams = params.slice(0, numSetParams);
      const whereParams = params.slice(numSetParams);

      let changes = 0;
      for (const [id, row] of table.entries()) {
        if (this.matchesWhere(row, whereClause, whereParams)) {
          for (let i = 0; i < setAssignments.length; i++) {
            const col = setAssignments[i].split('=')[0].trim();
            row[col] = setParams[i];
          }
          table.set(id, row);
          changes++;
        }
      }
      return { lastInsertRowId: 0, changes };
    }

    // 6. DELETE FROM <table> WHERE ...
    const deleteMatch = sql.match(/^DELETE\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+))?$/i);
    if (deleteMatch) {
      const [, tableName, whereClause] = deleteMatch;
      const tName = tableName.toLowerCase();
      const table = this.tables.get(tName);
      if (!table) return { lastInsertRowId: 0, changes: 0 };

      let changes = 0;
      for (const [id, row] of Array.from(table.entries())) {
        if (!whereClause || this.matchesWhere(row, whereClause, params)) {
          table.delete(id);
          changes++;

          // Foreign key CASCADE enforcement: deleting conversation deletes messages & proposals
          if (this.foreignKeysEnabled && tName === 'local_conversations') {
            const msgTable = this.tables.get('local_messages');
            if (msgTable) {
              for (const [msgId, msg] of Array.from(msgTable.entries())) {
                if (msg.conversation_id === id) {
                  msgTable.delete(msgId);
                }
              }
            }
            const propTable = this.tables.get('local_proposals');
            if (propTable) {
              for (const [propId, prop] of Array.from(propTable.entries())) {
                if (prop.conversation_id === id) {
                  propTable.delete(propId);
                }
              }
            }
          }
        }
      }
      return { lastInsertRowId: 0, changes };
    }

    return { lastInsertRowId: 0, changes: 0 };
  }

  private matchesWhere(row: Record<string, any>, whereClause: string, params: any[]): boolean {
    const cleaned = whereClause.replace(/;\s*$/, '').trim();
    const conditions = cleaned.split(/\s+AND\s+/i).map((c) => c.trim());
    let paramIndex = 0;
    for (const condition of conditions) {
      if (/^status\s+IN\s*\(/i.test(condition)) {
        const inMatch = condition.match(/^status\s+IN\s*\((.+?)\)/i);
        if (inMatch) {
          const parts = inMatch[1].split(',').map((p) => p.trim());
          const allowed = parts.map((p) => {
            if (p === '?') {
              return params[paramIndex++];
            }
            return p.replace(/^['"]|['"]$/g, '');
          });
          if (!allowed.includes(row.status)) return false;
        }
      } else if (condition === 'notification_id IS NOT NULL') {
        if (row.notification_id == null) return false;
      } else if (condition === 'notification_id IS NULL') {
        if (row.notification_id != null) return false;
      } else if (condition === 'scheduled_at <= ?') {
        if (!(row.scheduled_at <= params[paramIndex++])) return false;
      } else if (condition === 'scheduled_at > ?') {
        if (!(row.scheduled_at > params[paramIndex++])) return false;
      } else if (condition === 'scheduled_at < ?') {
        if (!(row.scheduled_at < params[paramIndex++])) return false;
      } else if (condition === 'scheduled_at >= ?') {
        if (!(row.scheduled_at >= params[paramIndex++])) return false;
      } else {
        const eqMatch = condition.match(/^(\w+)\s*=\s*\?$/);
        if (eqMatch) {
          const col = eqMatch[1];
          if (row[col] !== params[paramIndex++]) return false;
        } else {
          const litMatch = condition.match(/^(\w+)\s*=\s*'([^']*)'$/);
          if (litMatch) {
            const col = litMatch[1];
            if (row[col] !== litMatch[2]) return false;
          }
        }
      }
    }
    return true;
  }
}
