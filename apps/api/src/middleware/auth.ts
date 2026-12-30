import { profiles, sessionReader } from './session.js';
import { coalesce } from '../utils/coalesce.js';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import type { ProjectRecord } from '../types.js';
import { verifyToken } from '../utils/crypto.js';

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function extractApiKey(request: FastifyRequest): string | undefined {
  const headerKey =
    (request.headers['x-api-key'] as string | undefined) ??
    (request.headers['apikey'] as string | undefined);
  if (headerKey) return headerKey.trim();

  const auth = request.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith('msb_anon_') || token.startsWith('msb_service_')) {
      return token;
    }
  }
  return undefined;
}

function extractBearerJwt(request: FastifyRequest): string | undefined {
  const auth = request.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return undefined;
  const token = auth.slice(7).trim();
  if (token.startsWith('msb_anon_') || token.startsWith('msb_service_')) {
    return undefined;
  }
  return token;
}

export function createAuthMiddleware(db: DbClient, config: AppConfig) {
  const failedAdminAttempts = new Map<string, { count: number; lockedUntil: number }>();

  async function requireAdminSecret(request: FastifyRequest, reply: FastifyReply) {
    const ip = request.ip ?? 'unknown';
    const now = Date.now();
    const record = failedAdminAttempts.get(ip);
    if (record && record.lockedUntil > now) {
      return reply.code(429).send({
        error: 'Too many failed admin login attempts. Please wait 5 minutes and try again.',
      });
    }

    const secret = request.headers['x-admin-secret'];
    if (typeof secret !== 'string' || !safeEqualString(secret, config.adminSecret)) {
      const nextCount = (record?.count ?? 0) + 1;
      failedAdminAttempts.set(ip, {
        count: nextCount,
        lockedUntil: nextCount >= 10 ? now + 5 * 60_000 : 0,
      });
      return reply.code(401).send({ error: 'Unauthorized: invalid or missing x-admin-secret' });
    }
    failedAdminAttempts.delete(ip);
  }

  const readSession=sessionReader(db);
  const disabled=new WeakSet<FastifyRequest>();
  const lookupProject=coalesce(async (apiKey:string)=>{
    const res = await db.query<ProjectRecord>(
      `SELECT id, name, slug, anon_key, service_key, plan_tier, never_pauses, single_device_auth, created_at
       FROM _msb_projects
       WHERE anon_key = $1 OR service_key = $1
       LIMIT 1`,
      [apiKey]
    );

    return res.rows[0];
  });

  async function requireProjectKey(request: FastifyRequest, reply: FastifyReply) {
    const apiKey = extractApiKey(request);
    if (!apiKey) {
      return reply.code(401).send({ error: 'Missing project API key (x-api-key or apikey header)' });
    }

    const project = await lookupProject(apiKey);
    if (!project) {
      return reply.code(401).send({ error: 'Invalid project API key' });
    }

    request.project = {...project};
    request.keyRole = safeEqualString(apiKey, project.service_key) ? 'service' : 'anon';

    const jwtToken = extractBearerJwt(request);
    if (!jwtToken) return;
    let decoded;
    try { decoded=verifyToken(jwtToken,config.jwtSecret); }
    catch { return; } // Public routes may be accessed anonymously.
    if(decoded.type!=='access'||decoded.projectId!==project.id||!decoded.sid)return;
    const row=await readSession({uid:decoded.sub,pid:project.id,sid:decoded.sid});
    if(row?.is_disabled){disabled.add(request);return;}
    if(!row?.valid)return;
    profiles.set(request,row);
    request.authUser={id:row.id,projectId:row.project_id,email:row.email,role:row.role};
  }

  async function requireServiceKey(request: FastifyRequest, reply: FastifyReply) {
    await requireProjectKey(request, reply);
    if (reply.sent) return;
    if (request.keyRole !== 'service') {
      return reply.code(403).send({ error: 'Forbidden: service_role API key required' });
    }
  }

  async function requireUserJwt(request: FastifyRequest, reply: FastifyReply) {
    await requireProjectKey(request, reply);
    if (reply.sent) return;

    if(disabled.has(request))return reply.code(403).send({error:'Account has been disabled'});
    if(!request.authUser)return reply.code(401).send({error:'Valid access token and active session required'});
  }

  return {
    requireAdminSecret,
    requireProjectKey,
    requireServiceKey,
    requireUserJwt,
  };
}

