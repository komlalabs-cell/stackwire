import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../db/client.js';

export const APP_VERSION = '0.4.0';

export function registerHealthRoutes(app: FastifyInstance, db: DbClient) {
  app.get('/', async (request, reply) => {
    const accept = String(request.headers.accept ?? '');
    if (accept.includes('text/html')) {
      return reply.redirect('https://stackwire-web.vercel.app');
    }
    return reply.send({
      status: 'ok',
      service: 'stackwire-api',
      version: APP_VERSION,
      web: 'https://stackwire-web.vercel.app',
      health: '/health',
      docs: '/llms.txt',
      mcp: '/v1/mcp',
    });
  });

  app.get('/health', async (_request, reply) => {
    await db.query('SELECT 1');
    return reply.send({
      status: 'ok',
      service: 'stackwire-api',
      version: APP_VERSION,
      build: process.env.STACKWIRE_BUILD_ID || process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) || null,
      timestamp: new Date().toISOString(),
    });
  });
}
