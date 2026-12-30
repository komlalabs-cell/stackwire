import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/client.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';

const sqlBodySchema = z.object({
  query: z.string().min(1).max(50000),
  params: z.array(z.unknown()).optional().default([]),
  readOnly: z.boolean().optional().default(false),
  timeoutMs: z.number().int().min(500).max(15000).optional().default(5000),
  explain: z.boolean().optional().default(false),
});

const savedQuerySchema = z.object({
  name: z.string().trim().min(1).max(120),
  query: z.string().min(1).max(50000),
  readOnly: z.boolean().optional().default(false),
});

// Defense-in-depth guardrails in addition to strict schema-scoped search_path,
// transaction isolation, statement_timeout, and read-only transaction controls.
const BLOCKED_SQL_PATTERNS = [
  /\b_msb_[a-z0-9_]+\b/i,
  /\bpublic\s*\.\s*_msb_/i,
  /\bproj_[a-f0-9]+\b/i,
  /\bpg_authid\b/i,
  /\bpg_shadow\b/i,
  /\bpg_catalog\.pg_auth/i,
  /\bcopy\b[\s\S]*\bprogram\b/i,
  /\b(?:set|reset)\s+(?:local\s+)?(?:role|session\s+authorization|search_path)\b/i,
  /\b(?:create|alter|drop)\s+(?:role|user|database|tablespace|extension|schema)\b/i,
  /\bpg_read_file\b|\bpg_ls_dir\b|\bpg_execute_server_program\b|\blo_import\b|\blo_export\b/i,
];

export function registerSqlRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireServiceKey: (req: any, rep: any) => Promise<unknown>,
  safeProjectSql: boolean
) {
  app.post(
    '/v1/sql',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      if (!safeProjectSql) {
        return reply.code(503).send({ error: 'SQL execution is disabled on this deployment' });
      }
      const parsed = sqlBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      const rawQuery = parsed.data.query.trim();
      if (BLOCKED_SQL_PATTERNS.some((rx) => rx.test(rawQuery))) {
        return reply.code(403).send({
          error: 'Forbidden: SQL queries are isolated to your project schema and cannot access platform tables, roles, or other projects',
        });
      }

      const projectId = request.project!.id;
      const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');
      const queryToRun = parsed.data.explain ? `EXPLAIN (FORMAT JSON) ${rawQuery}` : rawQuery;
      const started = Date.now();

      try {
        const result = await db.transaction(async (tx) => {
          // Strict project-only search_path (intentionally excludes public._msb_*)
          await tx.exec(`SET LOCAL search_path TO ${schemaIdent}`);
          await tx.exec(`SET LOCAL statement_timeout = '${parsed.data.timeoutMs}'`);
          if (parsed.data.readOnly) {
            await tx.exec('SET TRANSACTION READ ONLY');
          }
          return tx.query(queryToRun, parsed.data.params);
        });
        const durationMs = Date.now() - started;

        await db
          .query(
            `INSERT INTO _msb_sql_history (id, project_id, query, status, row_count, duration_ms)
             VALUES ($1, $2, $3, 'ok', $4, $5)`,
            [randomUUID(), projectId, rawQuery.slice(0, 4000), result.rowCount, durationMs]
          )
          .catch(() => {});

        return reply.send({
          rows: result.rows,
          rowCount: result.rowCount,
          executionTimeMs: durationMs,
          readOnly: parsed.data.readOnly,
          schema: projectSchemaName(projectId),
        });
      } catch (err: any) {
        const durationMs = Date.now() - started;
        await db
          .query(
            `INSERT INTO _msb_sql_history (id, project_id, query, status, row_count, duration_ms, error_message)
             VALUES ($1, $2, $3, 'error', 0, $4, $5)`,
            [randomUUID(), projectId, rawQuery.slice(0, 4000), durationMs, String(err?.message ?? 'SQL error').slice(0, 500)]
          )
          .catch(() => {});
        return reply.code(400).send({
          error: err?.message ?? 'SQL execution failed',
          code: err?.code,
          executionTimeMs: durationMs,
        });
      }
    }
  );

  // Saved Queries
  app.get('/v1/sql/saved', { preHandler: requireServiceKey }, async (request, reply) => {
    const res = await db.query(
      `SELECT id, name, query, read_only, created_at, updated_at
       FROM _msb_sql_saved_queries
       WHERE project_id = $1
       ORDER BY updated_at DESC`,
      [request.project!.id]
    );
    return reply.send({ queries: res.rows });
  });

  app.post('/v1/sql/saved', { preHandler: requireServiceKey }, async (request, reply) => {
    const parsed = savedQuerySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
    }
    const id = randomUUID();
    const res = await db.query(
      `INSERT INTO _msb_sql_saved_queries (id, project_id, name, query, read_only)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, query, read_only, created_at, updated_at`,
      [id, request.project!.id, parsed.data.name, parsed.data.query, parsed.data.readOnly]
    );
    return reply.code(201).send({ savedQuery: res.rows[0] });
  });

  app.delete('/v1/sql/saved/:id', { preHandler: requireServiceKey }, async (request, reply) => {
    const { id } = request.params as { id: string };
    await db.query(
      `DELETE FROM _msb_sql_saved_queries WHERE id = $1 AND project_id = $2`,
      [id, request.project!.id]
    );
    return reply.send({ deleted: id });
  });

  // Query History
  app.get('/v1/sql/history', { preHandler: requireServiceKey }, async (request, reply) => {
    const res = await db.query(
      `SELECT id, query, status, row_count, duration_ms, error_message, created_at
       FROM _msb_sql_history
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [request.project!.id]
    );
    return reply.send({ history: res.rows });
  });
}
