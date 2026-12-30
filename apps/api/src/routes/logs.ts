import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../db/client.js';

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
    reply.header('Cache-Control','private, no-store');
    const [logsRes, slowRes, usersRes, otpRes, storageRes, backupRes] = await Promise.all([
      db.query<{total:number;failed:number;avg_ms:number;p50:number;p95:number;p99:number}>(
        `SELECT COUNT(*)::integer AS total, COUNT(*) FILTER (WHERE status_code>=400)::integer AS failed,
          COALESCE(ROUND(AVG(duration_ms)),0)::integer AS avg_ms,
          COALESCE(percentile_disc(0.50) WITHIN GROUP (ORDER BY duration_ms),0) AS p50,
          COALESCE(percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms),0) AS p95,
          COALESCE(percentile_disc(0.99) WITHIN GROUP (ORDER BY duration_ms),0) AS p99
         FROM _msb_logs WHERE project_id=$1 AND created_at > NOW()-INTERVAL '24 hours'`,
        [projectId]
      ),
      db.query(
        `SELECT status_code,duration_ms,path,method FROM _msb_logs
         WHERE project_id=$1 AND created_at > NOW()-INTERVAL '24 hours' AND duration_ms>=500
         ORDER BY duration_ms DESC,created_at DESC LIMIT 10`,[projectId]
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

    const { total:totalRequests, failed:failedRequests, avg_ms:avgLatencyMs, p50, p95, p99 } = logsRes.rows[0];
    const slowRequests=slowRes.rows;

    return reply.send({
      window: '24h',
      requests: {
        total: totalRequests,
        failed: failedRequests,
        successRate: totalRequests > 0 ? Number((((totalRequests - failedRequests) / totalRequests) * 100).toFixed(2)) : 100,
        avgLatencyMs,
        p50LatencyMs: p50,
        p95LatencyMs: p95,
        p99LatencyMs: p99,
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

