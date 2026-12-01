import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool, PoolClient } from 'pg';

export interface MigrationFile {
  id: string;
  filePath: string;
  sql: string;
  checksum: string;
}

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
}

const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

const CREATE_LEDGER_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    id VARCHAR(128) PRIMARY KEY,
    checksum CHAR(64) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

export function computeSqlChecksum(sql: string): string {
  return crypto.createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/**
 * Loads ordered SQL migration files from disk (`001_*.sql`, `002_*.sql`, `002b_*.sql`, ...).
 */
export function loadMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR): MigrationFile[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found: ${migrationsDir}`);
  }

  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  return files.map((file) => {
    const filePath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(filePath, 'utf8');
    return {
      id: file,
      filePath,
      sql,
      checksum: computeSqlChecksum(sql)
    };
  });
}

/**
 * Transactional, idempotent PostgreSQL 16+ migration runner (`EP04-T1` / `#38`).
 * Tracks checksums in `schema_migrations` and rolls back on any SQL failure.
 */
export class DatabaseMigrator {
  constructor(
    private readonly pool: Pool,
    private readonly migrationsDir = DEFAULT_MIGRATIONS_DIR
  ) {}

  public listMigrations(): MigrationFile[] {
    return loadMigrationFiles(this.migrationsDir);
  }

  public async runMigrations(): Promise<MigrationRunResult> {
    const migrations = this.listMigrations();
    const client = await this.pool.connect();
    const applied: string[] = [];
    const skipped: string[] = [];

    try {
      await client.query(CREATE_LEDGER_SQL);
      const existingRows = await client.query<{ id: string; checksum: string }>(
        'SELECT id, checksum FROM schema_migrations ORDER BY id ASC'
      );
      const existingMap = new Map(existingRows.rows.map((r) => [r.id, r.checksum]));

      for (const migration of migrations) {
        const recordedChecksum = existingMap.get(migration.id);
        if (recordedChecksum) {
          if (recordedChecksum !== migration.checksum) {
            throw new Error(
              `Migration checksum mismatch for ${migration.id}: recorded=${recordedChecksum} current=${migration.checksum}`
            );
          }
          skipped.push(migration.id);
          continue;
        }

        await this.executeInTransaction(client, migration);
        applied.push(migration.id);
      }

      return { applied, skipped };
    } finally {
      client.release();
    }
  }

  /**
   * Dry-run verification: runs pending migrations inside a transaction and rolls back
   * so CI or pre-flight checks can validate DDL cleanly without mutating schema state.
   */
  public async verifyWithRollback(): Promise<string[]> {
    const migrations = this.listMigrations();
    const client = await this.pool.connect();
    const verified: string[] = [];

    try {
      await client.query('BEGIN');
      await client.query(CREATE_LEDGER_SQL);
      for (const migration of migrations) {
        await client.query(migration.sql);
        verified.push(migration.id);
      }
      await client.query('ROLLBACK');
      return verified;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private async executeInTransaction(client: PoolClient, migration: MigrationFile): Promise<void> {
    await client.query('BEGIN');
    try {
      await client.query(migration.sql);
      await client.query(
        'INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)',
        [migration.id, migration.checksum]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  }
}
