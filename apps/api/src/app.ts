import {coalesce} from './utils/coalesce.js';
import { registerExamRoutes } from './routes/exams.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getCanonicalWebUrl } from './utils/release.js';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify from 'fastify';
import { loadConfig, type AppConfig } from './config.js';
import { createDbClient, type DbClient } from './db/client.js';
import { runMigrations } from './db/migrations.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerAuthAdvancedRoutes } from './routes/auth-advanced.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBackupRoutes } from './routes/backups.js';
import { registerBillingRoutes } from './routes/billing.js';
import { registerDeveloperRoutes } from './routes/developers.js';
import { registerFunctionRoutes } from './routes/functions.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerLogRoutes } from './routes/logs.js';
import { registerMcpAndOpenApiRoutes } from './routes/mcp.js';
import { registerPolicyRoutes } from './routes/policies.js';
import { registerProjectRoutes } from './routes/projects.js';
import { RealtimeHub, registerRealtimeRoutes } from './routes/realtime.js';
import { registerRestRoutes } from './routes/rest.js';
import { registerSqlRoutes } from './routes/sql.js';
import { registerStorageRoutes } from './routes/storage.js';
import { registerStoreRoutes } from './routes/store.js';
import { registerTableRoutes } from './routes/tables.js';

export interface BuildAppOptions {
  config: AppConfig;
  inMemoryDb?: boolean;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions) {
  const { config, inMemoryDb = false, logger = true } = options;

  const db: DbClient = await createDbClient({
    databaseUrl: config.databaseUrl,
    pgliteDataDir: config.pgliteDataDir,
    inMemory: inMemoryDb,
  });

  try { await runMigrations(db); } catch (error) { await db.close(); throw error; }

  const app = Fastify({ logger, trustProxy: Boolean(process.env.VERCEL), bodyLimit: 10 * 1024 * 1024 });
  const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  await app.register(cors, {
    origin: allowedOrigins.length > 0 ? allowedOrigins : [new URL(getCanonicalWebUrl()).origin, "https://electioncontrol.vercel.app", ...(process.env.NODE_ENV==="production"?[]:["http://localhost:3000"])],
  });
  await app.register(websocket);

  // Strict Security Headers
  app.addHook('onSend', async (_request, reply, payload) => {
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control','private, no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    return payload;
  });

  await db.exec(`CREATE TABLE IF NOT EXISTS _msb_request_windows (
    bucket TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL, hits INTEGER NOT NULL
  )`);
  await db.exec('CREATE INDEX IF NOT EXISTS idx_msb_request_expiry ON _msb_request_windows(expires_at)');
  // Fixed-window Rate Limiter (300 req/min general; 20 req/min on auth endpoints)
  const rateLimitMax = Number(process.env.RATE_LIMIT_MAX ?? 300);
  const authRateLimitMax = Number(process.env.AUTH_RATE_LIMIT_MAX ?? (inMemoryDb ? 200 : 20));
  const ipBuckets = new Map<string, { count: number; resetAt: number }>();
  function pruneExpired(map: Map<string, { count: number; resetAt: number }>, now: number) {
    if (map.size < 1000) return;
    for (const [key, entry] of map) {
      if (now > entry.resetAt) map.delete(key);
    }
  }

  // Global production-safe error handler (no leaked stack traces)
  app.setErrorHandler((err: any, request, reply) => {
    request.log.error({statusCode:err?.statusCode, requestId:request.id},'Request failed');
    const status = typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
    const message =
      status >= 500 && process.env.NODE_ENV === 'production'
        ? 'Internal server error'
        : err?.message ?? 'Request failed';
    return reply.code(status).send({ error: message });
  });

  // Accept opaque client buckets only from a project server that proves service-key possession.
  const relayProject=coalesce(async (projectKey:string)=>
    (await db.query<{id:string;service_key:string}>(
      'SELECT id,service_key FROM _msb_projects WHERE anon_key=$1 OR service_key=$1 LIMIT 1',[projectKey])).rows[0]);
  const relayClients = new WeakMap<object,string>();
  app.addHook('onRequest', async (request, reply) => {
    const relay = request.headers['x-sw-client'];
    const projectKey = request.headers['x-api-key'];
    if (typeof relay==='string' && typeof projectKey==='string' && /^[a-f0-9]{64}\.\d{13}\.[a-f0-9]{64}$/.test(relay)) {
      const [client, timestamp, mac] = relay.split('.');
      if (Math.abs(Date.now()-Number(timestamp)) < 60000) {
        const project = await relayProject(projectKey);
        if (project) {
          const expected = createHmac('sha256',project.service_key).update('sw-client:'+client+'.'+timestamp).digest();
          if (timingSafeEqual(expected,Buffer.from(mac,'hex'))) relayClients.set(request,project.id+':'+client);
        }
      }
    }
    if (inMemoryDb || rateLimitMax <= 0) return;
    const ip = relayClients.get(request) ?? request.ip ?? 'unknown';
    const now = Date.now();
    pruneExpired(ipBuckets, now);

    const urlPath = request.url.split('?')[0] ?? '';

    if (request.method === 'OPTIONS') return;
    if (urlPath.startsWith('/v1/auth/') && request.method === 'POST') {
      reply.header('Cache-Control','no-store');
    }
    const bucket = ipBuckets.get(ip);
    if (!bucket || now > bucket.resetAt) {
      ipBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
      return;
    }
    bucket.count += 1;
    if (bucket.count > rateLimitMax) {
      return reply.code(429).send({ error: 'Rate limit exceeded. Try again shortly.' });
    }
  });

  // Shared across serverless instances. Use a separate account budget even behind a relay.
  app.addHook('preValidation', async (request, reply) => {
    const path = request.routeOptions.url || '';
    if (request.method !== 'POST' || !/^\/v1\/(auth\/|dev\/(login|signup|request-reset|reset-password|verify-email|resend-verification))/.test(path)) return;
    reply.header('Cache-Control','no-store');
    const body = (request.body ?? {}) as Record<string,unknown>;
    const subject = String(body.email || body.phone || '').trim().toLowerCase().slice(0,320);
    const max = Number.isSafeInteger(authRateLimitMax) && authRateLimitMax>0 ? authRateLimitMax : 20;
    for (const key of ['ip:'+(relayClients.get(request) ?? request.ip), ...(subject ? ['account:'+subject] : [])]) {
      const bucket = createHash('sha256').update(key).digest('hex');
      const result = await db.query<{hits:number}>(`INSERT INTO _msb_request_windows AS w VALUES ($1, NOW()+interval '60 seconds',1)
        ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN w.expires_at<=NOW() THEN 1 ELSE w.hits+1 END,
        expires_at=CASE WHEN w.expires_at<=NOW() THEN EXCLUDED.expires_at ELSE w.expires_at END RETURNING hits`,[bucket]);
      if (result.rows[0].hits>max) return reply.header('Retry-After','60').code(429).send({error:'Please wait before retrying authentication.'});
    }
    if (Math.random()<0.005) await db.query('DELETE FROM _msb_request_windows WHERE expires_at<NOW()');
  });

  const auth = createAuthMiddleware(db, config);
  const realtimeHub = new RealtimeHub();

  registerHealthRoutes(app, db, auth.requireAdminSecret);
  registerExamRoutes(app, db, auth.requireUserJwt);
  registerProjectRoutes(app, db, auth.requireAdminSecret);
  registerDeveloperRoutes(app, db, config);
  registerBillingRoutes(app, db, config);
  registerBackupRoutes(app, db, auth.requireAdminSecret);
  registerAuthRoutes(app, db, config, {
    requireProjectKey: auth.requireProjectKey,
    requireServiceKey: auth.requireServiceKey,
    requireUserJwt: auth.requireUserJwt,
  });
  registerAuthAdvancedRoutes(app, db, config, {
    requireProjectKey: auth.requireProjectKey,
    requireServiceKey: auth.requireServiceKey,
    requireUserJwt: auth.requireUserJwt,
  });
  registerTableRoutes(app, db, auth.requireServiceKey);
  registerPolicyRoutes(app, db, auth.requireServiceKey);
  registerRestRoutes(app, db, auth.requireProjectKey, realtimeHub);
  registerRealtimeRoutes(app, db, realtimeHub, auth.requireProjectKey);
  registerSqlRoutes(app, db, auth.requireServiceKey, config.safeProjectSql);
  registerStorageRoutes(app, db, config, {
    requireProjectKey: auth.requireProjectKey,
    requireServiceKey: auth.requireServiceKey,
  });
  registerMcpAndOpenApiRoutes(app, db, auth.requireAdminSecret, auth.requireServiceKey);
  registerStoreRoutes(app, db, auth.requireAdminSecret);
  registerFunctionRoutes(app, db, {
    requireProjectKey: auth.requireProjectKey,
    requireServiceKey: auth.requireServiceKey,
  }, config.trustedExecution);
  registerAiRoutes(app, db, auth.requireAdminSecret);
  registerLogRoutes(app, db, auth.requireServiceKey);

  app.addHook('onClose', async () => {
    await db.close();
  });

  return { app, db };
}

let vercelAppPromise: ReturnType<typeof buildApp> | null = null;

async function getVercelApp() {
  if (!vercelAppPromise) {
    vercelAppPromise = buildApp({ config: loadConfig(), logger: false }).then(async (built) => {
      await built.app.ready();
      return built;
    }).catch(error=>{vercelAppPromise=null;throw error;});
  }
  return vercelAppPromise;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const { app } = await getVercelApp();
  app.server.emit('request', req, res);
}

