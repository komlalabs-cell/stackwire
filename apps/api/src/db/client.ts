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
  poolStats?(): {total:number;idle:number;waiting:number;max:number;errors:number};
  close(): Promise<void>;
}

export async function createDbClient(options: {
  databaseUrl?: string;
  pgliteDataDir?: string;
  inMemory?: boolean;
}): Promise<DbClient> {
  if (options.databaseUrl) {
    const configured=Number(process.env.STACKWIRE_POOL_MAX);
    const max=Number.isInteger(configured) && configured>=1 && configured<=30 ? configured : 6;
    const pool = new Pool({ connectionString: options.databaseUrl, max, idleTimeoutMillis:15000,
      connectionTimeoutMillis:10000, keepAlive:true, application_name:'stackwire-api' });
    let errors=0;
    pool.on('error',()=>{ errors++; });
    try { await pool.query('SELECT 1'); } catch(error) { await pool.end(); throw error; }
    return {
      poolStats:()=>({total:pool.totalCount,idle:pool.idleCount,waiting:pool.waitingCount,max,errors}),
      async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []) {
        const res = await pool.query(sql, params);
        return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
      },
      async exec(sql: string) {
        await pool.query(sql);
      },
      async transaction<T>(work: (connection: DbConnection) => Promise<T>) {
        const client = await pool.connect();
        let discard=false;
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
          try { await client.query('ROLLBACK'); } catch { discard=true; }
          throw error;
        } finally {
          client.release(discard);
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

