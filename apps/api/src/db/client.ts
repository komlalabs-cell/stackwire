import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Pool } from 'pg';

export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbConnection {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>;
}

export interface DbClient extends DbConnection {
  transaction<T>(work: (connection: DbConnection) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function createDbClient(options: {
  databaseUrl?: string;
  pgliteDataDir?: string;
  inMemory?: boolean;
}): Promise<DbClient> {
  if (options.databaseUrl) {
    const pool = new Pool({ connectionString: options.databaseUrl });
    await pool.query('SELECT 1');
    return {
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        const res = await pool.query(sql, params);
        return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
      },
      async exec(sql: string) {
        await pool.query(sql);
      },
      async transaction<T>(work: (connection: DbConnection) => Promise<T>) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await work({
            async query<T>(sql: string, params: unknown[] = []) {
              const res = await client.query(sql, params);
              return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
            },
            async exec(sql) {
              await client.query(sql);
            },
          });
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      },
      async close() {
        await pool.end();
      },
    };
  }

  let pg: PGlite;
  if (options.inMemory) {
    pg = new PGlite();
  } else {
    const dir = options.pgliteDataDir ?? './data/pglite';
    mkdirSync(dirname(dir), { recursive: true });
    pg = new PGlite(dir);
  }
  await pg.waitReady;

  return {
    async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await pg.query<T>(sql, params);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
    async exec(sql: string) {
      await pg.exec(sql);
    },
    transaction(work) {
      return pg.transaction((tx) => work({
        async query<T>(sql: string, params: unknown[] = []) {
          const res = await tx.query<T>(sql, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        async exec(sql) {
          await tx.exec(sql);
        },
      }));
    },
    async close() {
      await pg.close();
    },
  };
}
