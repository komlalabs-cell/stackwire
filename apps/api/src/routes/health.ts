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

export function registerHealthRoutes(app: FastifyInstance, db: DbClient) {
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
    await db.query('SELECT 1');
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
