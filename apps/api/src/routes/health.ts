import {poolAlerts} from '../utils/monitoring.js';
import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../db/client.js';
import {
  getBuildCommit,
  getCanonicalApiUrl,
  getCanonicalWebUrl,
  MCP_PROTOCOL_VERSION,
  MIN_COMPATIBLE_WEB_VERSION,
  OPENAPI_SPEC_VERSION,
  STACKWIRE_VERSION,
} from '../utils/release.js';

export const APP_VERSION = STACKWIRE_VERSION;

export function registerHealthRoutes(app: FastifyInstance, db: DbClient, requireAdmin: (req:any,rep:any)=>Promise<unknown>) {
  app.get('/status',async (_req,reply)=>{
    reply.header('Cache-Control','no-store');
    const checkedAt=new Date().toISOString();
    try {
      await db.query('SELECT 1');
      return reply.send({api:'operational',database:'operational',checkedAt,version:STACKWIRE_VERSION});
    } catch {
      return reply.code(503).send({api:'operational',database:'unavailable',checkedAt,version:STACKWIRE_VERSION});
    }
  });
  app.get('/v1/platform/readiness',{preHandler:requireAdmin},async (_req,reply)=>{
    const start=performance.now();
    await db.query('SELECT 1');
    return reply.send({databaseMs:Math.round(performance.now()-start),pool:db.poolStats?.()??null,alerts:poolAlerts(db.poolStats?.()),
      notificationConfigured:Boolean(process.env.STACKWIRE_ALERT_URL),
      uptimeSeconds:Math.floor(process.uptime()),schedulerConfigured:Boolean(process.env.CRON_SECRET)});
  });
  app.get('/', async (request, reply) => {
    const accept = String(request.headers.accept ?? '');
    const webUrl = getCanonicalWebUrl();
    if (accept.includes('text/html')) {
      return reply.redirect(webUrl);
    }
    const apiUrl = getCanonicalApiUrl(request);
    return reply.send({
      status: 'ok',
      service: 'stackwire-api',
      version: STACKWIRE_VERSION,
      build: getBuildCommit(),
      minCompatibleWebVersion: MIN_COMPATIBLE_WEB_VERSION,
      protocols: {
        openapi: OPENAPI_SPEC_VERSION,
        mcp: MCP_PROTOCOL_VERSION,
      },
      apiUrl,
      web: webUrl,
      health: `${apiUrl}/health`,
      docs: `${apiUrl}/llms.txt`,
      openapi: `${apiUrl}/v1/openapi.json`,
      mcp: `${apiUrl}/v1/mcp`,
    });
  });

  app.get('/health', async (request, reply) => {
    const started=performance.now();
    await db.query('SELECT 1');
    reply.header('Cache-Control','no-store');
    reply.header('Server-Timing','db;dur='+(performance.now()-started).toFixed(1));
    return reply.send({
      status: 'ok',
      service: 'stackwire-api',
      version: STACKWIRE_VERSION,
      build: getBuildCommit(),
      minCompatibleWebVersion: MIN_COMPATIBLE_WEB_VERSION,
      protocols: {
        openapi: OPENAPI_SPEC_VERSION,
        mcp: MCP_PROTOCOL_VERSION,
      },
      canonicalApiUrl: getCanonicalApiUrl(request),
      timestamp: new Date().toISOString(),
    });
  });
}

