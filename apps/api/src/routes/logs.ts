import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../db/client.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function registerLogRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireServiceKey: (req: any, rep: any) => Promise<unknown>
) {
  app.addHook('onResponse', async (request, reply) => {
    if (request.url.startsWith('/health') || request.url.startsWith('/v1/logs')) return;
    const projectId = request.project?.id ?? null;
    const durationMs = Math.round(reply.elapsedTime ?? 0);
    db.query(
      `INSERT INTO _msb_logs (id, project_id, method, path, status_code, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), projectId, request.method, request.url.split('?')[0], reply.statusCode, durationMs]
    ).catch(() => {});
  });

  app.get('/v1/logs', { preHandler: requireServiceKey }, async (request, reply) => {
    const res = await db.query(
      `SELECT id, project_id, method, path, status_code, duration_ms, created_at
       FROM _msb_logs
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [request.project!.id]
    );
    return reply.send({ logs: res.rows });
  });

  app.get('/v1/logs/stats', { preHandler: requireServiceKey }, async (request, reply) => {
    const projectId = request.project!.id;
    const [logsRes, usersRes, otpRes, storageRes, backupRes] = await Promise.all([
      db.query<{ status_code: number; duration_ms: number; path: string; method: string }>(
        `SELECT status_code, duration_ms, path, method
         FROM _msb_logs
         WHERE project_id = $1 AND created_at > NOW() - INTERVAL '24 hours'
         ORDER BY created_at DESC
         LIMIT 2000`,
        [projectId]
      ),
      db.query<{ total: number; active_24h: number }>(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE last_login_at > NOW() - INTERVAL '24 hours')::int AS active_24h
         FROM _msb_users WHERE project_id = $1`,
        [projectId]
      ),
      db.query<{ otp_24h: number }>(
        `SELECT COUNT(*)::int AS otp_24h
         FROM _msb_otp_challenges WHERE project_id = $1 AND created_at > NOW() - INTERVAL '24 hours'`,
        [projectId]
      ),
      db.query<{ objects: number; bytes: string | number }>(
        `SELECT COUNT(*)::int AS objects, COALESCE(SUM(size_bytes), 0) AS bytes
         FROM _msb_objects WHERE project_id = $1`,
        [projectId]
      ),
      db.query<{ count: number; latest: string | null }>(
        `SELECT COUNT(*)::int AS count, MAX(created_at) AS latest
         FROM _msb_backups WHERE project_id = $1`,
        [projectId]
      ),
    ]);

    const rows = logsRes.rows;
    const durations = rows.map((r) => Number(r.duration_ms ?? 0)).sort((a, b) => a - b);
    const totalRequests = rows.length;
    const failedRequests = rows.filter((r) => r.status_code >= 400).length;
    const avgLatencyMs =
      durations.length > 0 ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length) : 0;
    const slowRequests = rows.filter((r) => r.duration_ms >= 500).slice(0, 10);

    return reply.send({
      window: '24h',
      requests: {
        total: totalRequests,
        failed: failedRequests,
        successRate: totalRequests > 0 ? Number((((totalRequests - failedRequests) / totalRequests) * 100).toFixed(2)) : 100,
        avgLatencyMs,
        p50LatencyMs: percentile(durations, 50),
        p95LatencyMs: percentile(durations, 95),
        p99LatencyMs: percentile(durations, 99),
        slowRequests,
      },
      users: {
        total: usersRes.rows[0]?.total ?? 0,
        active24h: usersRes.rows[0]?.active_24h ?? 0,
      },
      otpConsumption24h: otpRes.rows[0]?.otp_24h ?? 0,
      storage: {
        objectCount: storageRes.rows[0]?.objects ?? 0,
        usedBytes: Number(storageRes.rows[0]?.bytes ?? 0),
      },
      backups: {
        count: backupRes.rows[0]?.count ?? 0,
        latestAt: backupRes.rows[0]?.latest ?? null,
      },
    });
  });
}
