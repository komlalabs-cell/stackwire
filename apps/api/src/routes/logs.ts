import {phoneReady,phoneAllowed} from '../utils/messaging.js';
import {TIER_QUOTAS} from '../utils/quotas.js';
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
      [randomUUID(), projectId, request.method, request.routeOptions.url || 'unmatched', reply.statusCode, durationMs]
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
    const [logsRes, slowRes, usersRes, otpRes, storageRes, backupRes, usageRes] = await Promise.all([
      db.query<{total:number;failed:number;errors:number;limited:number;avg_ms:number;p50:number;p95:number;p99:number}>(
        `SELECT COUNT(*)::integer AS total, COUNT(*) FILTER (WHERE status_code>=400)::integer AS failed,
          COUNT(*) FILTER (WHERE status_code>=500)::int AS errors,
          COUNT(*) FILTER (WHERE status_code=429)::int AS limited,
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
      db.query<{ count: number; latest: string | null;state:string;bytes:string }>(
        `SELECT COUNT(*)::int AS count, MAX(created_at) AS latest,
         (array_agg(archive_state ORDER BY created_at DESC))[1] AS state, COALESCE(sum(size_bytes),0) AS bytes
         FROM _msb_backups WHERE project_id = $1`,
        [projectId]
      ),
      db.query<{sms:number;wa:number;failures:number}>(`
        SELECT count(*) FILTER(WHERE transport IN ('msg91','twilio') AND delivery_status='sent')::int sms,
          count(*) FILTER(WHERE transport='whatsapp' AND delivery_status='sent')::int wa,
          count(*) FILTER(WHERE delivery_status IN ('failed','configuration_required'))::int failures
        FROM _msb_otp_challenges WHERE project_id=$1 AND created_at>NOW()-interval '24 hours'`,[projectId]),
    ]);

    const { total:totalRequests, failed:failedRequests, avg_ms:avgLatencyMs, p50, p95, p99 } = logsRes.rows[0];
    const slowRequests=slowRes.rows;

    const usedBytes=Number(storageRes.rows[0]?.bytes??0);
    const backup=backupRes.rows[0];
    const messages=usageRes.rows[0];
    const rates=['COST_SMS_INR','COST_WHATSAPP_INR','COST_STORAGE_GIB_MONTH_INR','COST_REQUEST_1K_INR']
      .map(key=>process.env[key]?.trim()?Number(process.env[key]):NaN);
    const dailyEstimateInr=rates.every(n=>Number.isFinite(n)&&n>=0)
      ? Number((rates[0]*messages.sms+rates[1]*messages.wa+
        rates[2]*(usedBytes+Number(backup.bytes))/1073741824/30+rates[3]*totalRequests/1000).toFixed(2)) : null;
    const tier=request.project!.plan_tier??'free';
    const limit=(TIER_QUOTAS[tier as keyof typeof TIER_QUOTAS]??TIER_QUOTAS.free).maxStorageBytes;
    const alerts:string[]=[];
    if(logsRes.rows[0].errors) alerts.push(logsRes.rows[0].errors+' server errors in 24 hours');
    if(logsRes.rows[0].limited) alerts.push(logsRes.rows[0].limited+' rate-limited project requests');
    if(usedBytes>=limit*.8) alerts.push('File storage has reached 80% of the plan allowance');
    if(messages.failures) alerts.push('Review failed verification messages');
    if(!backup.latest || Date.now()-new Date(backup.latest).getTime()>36*3600000) alerts.push('No snapshot in the last 36 hours');
    if(backup.state==='failed') alerts.push('Off-site archive verification failed');
    return reply.send({
      operations:{tier,limit,alerts,
        msg91:phoneAllowed(projectId)&&phoneReady('msg91'),whatsapp:phoneAllowed(projectId)&&phoneReady('whatsapp'),messages,usedBytes,dailyEstimateInr,backupBytes:Number(backup.bytes),
        archive:backup.state??'none',lastSnapshot:backup.latest,scheduled:Boolean(process.env.CRON_SECRET)},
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

