import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { normalize } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { createStorageDriver } from '../storage/driver.js';
import { assertValidIdentifier } from '../utils/identifiers.js';
import { checkStorageQuota } from '../utils/quotas.js';

const createBucketSchema = z.object({
  name: z.string().min(1).max(63),
  isPublic: z.boolean().optional().default(false),
});

const uploadJsonSchema = z.object({
  path: z.string().min(1).max(300),
  contentBase64: z.string().min(1),
  mimeType: z.string().min(1).max(120).optional().default('application/octet-stream'),
});
const signObjectSchema = z.object({
  path: z.string().min(1).max(300),
  expiresInSeconds: z.number().int().min(10).max(604800).default(3600),
});

function sanitizeObjectPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = normalize(cleaned).replace(/\\/g, '/');
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('/../')) {
    throw new Error('Invalid object path');
  }
  return normalized;
}

export function registerStorageRoutes(
  app: FastifyInstance,
  db: DbClient,
  config: AppConfig,
  middleware: {
    requireProjectKey: (req: any, rep: any) => Promise<unknown>;
    requireServiceKey: (req: any, rep: any) => Promise<unknown>;
  }
) {
  const driver = createStorageDriver(config, db);

  function signature(projectId: string, bucket: string, path: string, id: string, expires: number) {
    return createHmac('sha256', config.jwtSecret)
      .update(JSON.stringify(['storage-v2', projectId, bucket, path, id, expires])).digest('base64url');
  }

  app.post(
    '/v1/storage/buckets',
    { preHandler: middleware.requireServiceKey },
    async (request, reply) => {
      const parsed = createBucketSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      try {
        assertValidIdentifier(parsed.data.name, 'bucket name');
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const id = randomUUID();
      try {
        const res = await db.query(
          `INSERT INTO _msb_buckets (id, project_id, name, is_public)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, is_public, created_at`,
          [id, request.project!.id, parsed.data.name, parsed.data.isPublic]
        );
        const row = res.rows[0] as any;
        return reply.code(201).send({
          bucket: {
            id: row.id,
            name: row.name,
            isPublic: row.is_public,
            createdAt: row.created_at,
          },
        });
      } catch (err: any) {
        if (err?.code === '23505') {
          return reply.code(409).send({ error: `Bucket "${parsed.data.name}" already exists` });
        }
        throw err;
      }
    }
  );

  app.get(
    '/v1/storage/buckets',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const res = await db.query(
        `SELECT id, name, is_public, created_at
         FROM _msb_buckets
         WHERE project_id = $1
         ORDER BY created_at ASC`,
        [request.project!.id]
      );
      return reply.send({
        buckets: res.rows.map((r: any) => ({
          id: r.id,
          name: r.name,
          isPublic: r.is_public,
          createdAt: r.created_at,
        })),
      });
    }
  );

  app.post(
    '/v1/storage/buckets/:bucket/upload',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const { bucket } = request.params as { bucket: string };
      const projectId = request.project!.id;
      const service = request.keyRole === 'service';
      const owner = request.authUser?.id ?? null;
      if (!service && !owner) return reply.code(401).send({ error: 'Sign in to upload files' });

      const bucketRes = await db.query(
        `SELECT id FROM _msb_buckets WHERE project_id = $1 AND name = $2 LIMIT 1`,
        [projectId, bucket]
      );
      if (bucketRes.rows.length === 0) {
        return reply.code(404).send({ error: `Bucket "${bucket}" not found` });
      }

      const parsed = uploadJsonSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      let safePath: string;
      try {
        safePath = sanitizeObjectPath(parsed.data.path);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const buffer = Buffer.from(parsed.data.contentBase64, 'base64');
      const quotaErr = await checkStorageQuota(
        db,
        projectId,
        buffer.length,
        request.project!.plan_tier
      );
      if (quotaErr) {
        return reply.code(402).send({ error: quotaErr });
      }
      const id = randomUUID();
      const mimeType = parsed.data.mimeType;
      const row = await db.transaction(async (tx) => {
        const res = await tx.query<{ id: string; bucket_name: string; object_path: string; mime_type: string; size_bytes: number; created_at: string }>(
          `INSERT INTO _msb_objects (id, project_id, bucket_name, object_path, mime_type, size_bytes, owner_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (project_id, bucket_name, object_path) DO UPDATE SET
             mime_type = EXCLUDED.mime_type, size_bytes = EXCLUDED.size_bytes
           WHERE $8::boolean OR _msb_objects.owner_id = EXCLUDED.owner_id
           RETURNING id, bucket_name, object_path, mime_type, size_bytes, created_at`,
          [id, projectId, bucket, safePath, mimeType, buffer.length, owner, service]
        );
        if (!res.rows[0]) return null;
        await driver.putObject(projectId, bucket, safePath, buffer, mimeType, tx);
        return res.rows[0];
      });
      if (!row) return reply.code(403).send({ error: 'Only the file owner can overwrite it' });
      return reply.code(201).send({
        object: {
          id: row.id,
          bucket: row.bucket_name,
          path: row.object_path,
          mimeType: row.mime_type,
          sizeBytes: row.size_bytes,
          createdAt: row.created_at,
        },
      });
    }
  );

  app.get(
    '/v1/storage/buckets/:bucket/files',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const { bucket } = request.params as { bucket: string };
      const res = await db.query(
        `SELECT o.id, o.bucket_name, o.object_path, o.mime_type, o.size_bytes, o.created_at
         FROM _msb_objects o JOIN _msb_buckets b ON b.project_id = o.project_id AND b.name = o.bucket_name
         WHERE o.project_id = $1 AND o.bucket_name = $2
           AND (b.is_public OR $3::boolean OR o.owner_id = $4::uuid)
         ORDER BY o.created_at DESC`,
        [request.project!.id, bucket, request.keyRole === 'service', request.authUser?.id ?? null]
      );
      return reply.send({
        files: res.rows.map((r: any) => ({
          id: r.id,
          bucket: r.bucket_name,
          path: r.object_path,
          mimeType: r.mime_type,
          sizeBytes: r.size_bytes,
          createdAt: r.created_at,
        })),
      });
    }
  );

  app.post(
    '/v1/storage/buckets/:bucket/sign',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const { bucket } = request.params as { bucket: string };
      const parsed = signObjectSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid path or expiration' });
      let safePath: string;
      try {
        safePath = sanitizeObjectPath(parsed.data.path);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }
      const projectId = request.project!.id;
      const object = await db.query<{ id: string }>(
        `SELECT o.id FROM _msb_objects o
         JOIN _msb_buckets b ON b.project_id = o.project_id AND b.name = o.bucket_name
         WHERE o.project_id = $1 AND o.bucket_name = $2 AND o.object_path = $3
           AND (b.is_public OR $4::boolean OR o.owner_id = $5::uuid)`,
        [projectId, bucket, safePath, request.keyRole === 'service', request.authUser?.id ?? null]
      );
      const id = object.rows[0]?.id;
      if (!id) return reply.code(404).send({ error: 'File not found' });
      const exp = Math.floor(Date.now() / 1000) + parsed.data.expiresInSeconds;
      const token = `${projectId}.${id}.${exp}.${signature(projectId, bucket, safePath, id, exp)}`;
      return reply.send({
        token,
        expiresAt: new Date(exp * 1000).toISOString(),
        signedUrl: `/v1/storage/buckets/${bucket}/files/${safePath.split('/').map(encodeURIComponent).join('/')}?token=${encodeURIComponent(token)}`,
      });
    }
  );

  app.get(
    '/v1/storage/buckets/:bucket/files/*',
    async (request, reply) => {
      const params = request.params as { bucket: string; '*': string };
      const query = (request.query ?? {}) as { token?: string; project?: string };

      let safePath: string;
      try {
        safePath = sanitizeObjectPath(params['*']);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      let projectId: string | undefined;
      let signedId: string | undefined;

      if (query.token) {
        const parts = query.token.split('.');
        if (parts.length === 4) {
          const [pid, id, expStr, sig] = parts;
          const exp = Number(expStr);
          if (Number.isSafeInteger(exp) && exp > Math.floor(Date.now() / 1000) &&
              z.string().uuid().safeParse(pid).success && z.string().uuid().safeParse(id).success) {
            const expected = signature(pid, params.bucket, safePath, id, exp);
            const a = Buffer.from(sig);
            const b = Buffer.from(expected);
            if (a.length === b.length && timingSafeEqual(a, b)) {
              projectId = pid;
              signedId = id;
            }
          }
        }
        if (!projectId) {
          return reply.code(401).send({ error: 'Invalid or expired signed URL token' });
        }
      } else if (request.headers['x-api-key'] || request.headers['apikey'] || request.headers.authorization) {
        await middleware.requireProjectKey(request, reply);
        if (reply.sent) return;
        projectId = request.project!.id;
      } else {
        if (query.project && !z.string().uuid().safeParse(query.project).success) {
          return reply.code(400).send({ error: 'Invalid project ID' });
        }
        const pubBucket = await db.query<{ project_id: string }>(
          `SELECT project_id FROM _msb_buckets WHERE name = $1 AND is_public = TRUE
             AND ($2::uuid IS NULL OR project_id = $2) LIMIT 2`,
          [params.bucket, query.project ?? null]
        );
        if (!pubBucket.rows[0]) {
          return reply.code(401).send({ error: 'Missing project API key or signed token' });
        }
        if (pubBucket.rows.length > 1) return reply.code(400).send({ error: 'Project ID is required for this bucket' });
        projectId = pubBucket.rows[0].project_id;
      }

      const objRes = await db.query<{ mime_type: string; is_public: boolean }>(
        `SELECT o.mime_type, b.is_public FROM _msb_objects o
         JOIN _msb_buckets b ON b.project_id = o.project_id AND b.name = o.bucket_name
         WHERE o.project_id = $1 AND o.bucket_name = $2 AND o.object_path = $3
           AND (($4::uuid IS NOT NULL AND o.id = $4)
             OR ($4::uuid IS NULL AND (b.is_public OR $5::boolean OR o.owner_id = $6::uuid)))`,
        [projectId, params.bucket, safePath, signedId ?? null, request.keyRole === 'service', request.authUser?.id ?? null]
      );
      if (objRes.rows.length === 0) {
        return reply.code(404).send({ error: 'File not found' });
      }

      const fileBuffer = await driver.getObject(projectId, params.bucket, safePath);
      reply.header('Content-Security-Policy', 'sandbox');
      if (!objRes.rows[0].is_public) reply.header('Cache-Control', 'private, no-store');
      return reply.header('Content-Type', objRes.rows[0].mime_type).send(fileBuffer);
    }
  );

  app.delete(
    '/v1/storage/buckets/:bucket/files/*',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const params = request.params as { bucket: string; '*': string };
      const projectId = request.project!.id;

      let safePath: string;
      try {
        safePath = sanitizeObjectPath(params['*']);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const deleted = await db.transaction(async (tx) => {
        const del = await tx.query(
          `DELETE FROM _msb_objects
           WHERE project_id = $1 AND bucket_name = $2 AND object_path = $3
             AND ($4::boolean OR owner_id = $5::uuid) RETURNING id`,
          [projectId, params.bucket, safePath, request.keyRole === 'service', request.authUser?.id ?? null]
        );
        if (!del.rows.length) return false;
        await driver.deleteObject(projectId, params.bucket, safePath, tx);
        return true;
      });
      if (!deleted) {
        return reply.code(404).send({ error: 'File not found' });
      }

      return reply.send({ deleted: safePath });
    }
  );

  // Rename / Move Object within a bucket
  app.post(
    '/v1/storage/buckets/:bucket/move',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const { bucket } = request.params as { bucket: string };
      const parsed = z
        .object({ fromPath: z.string().min(1).max(300), toPath: z.string().min(1).max(300) })
        .safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'fromPath and toPath are required' });

      const projectId = request.project!.id;
      let fromSafe: string;
      let toSafe: string;
      try {
        fromSafe = sanitizeObjectPath(parsed.data.fromPath);
        toSafe = sanitizeObjectPath(parsed.data.toPath);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const objRes = await db.query<{ id: string; mime_type: string; size_bytes: number; owner_id: string | null }>(
        `SELECT id, mime_type, size_bytes, owner_id FROM _msb_objects
         WHERE project_id = $1 AND bucket_name = $2 AND object_path = $3 LIMIT 1`,
        [projectId, bucket, fromSafe]
      );
      const obj = objRes.rows[0];
      if (!obj) return reply.code(404).send({ error: 'Source file not found' });
      if (request.keyRole !== 'service' && obj.owner_id !== request.authUser?.id) {
        return reply.code(403).send({ error: 'Not authorized to move this file' });
      }

      const data = await driver.getObject(projectId, bucket, fromSafe);
      if (!data) return reply.code(404).send({ error: 'Source file bytes missing' });

      await db.transaction(async (tx) => {
        await driver.putObject(projectId, bucket, toSafe, data, obj.mime_type || 'application/octet-stream', tx);
        await tx.query(
          `UPDATE _msb_objects SET object_path = $1 WHERE id = $2`,
          [toSafe, obj.id]
        );
        if (fromSafe !== toSafe) {
          await driver.deleteObject(projectId, bucket, fromSafe, tx);
        }
      });

      return reply.send({ moved: true, fromPath: fromSafe, toPath: toSafe });
    }
  );

  // Storage Usage Monitoring
  app.get(
    '/v1/storage/usage',
    { preHandler: middleware.requireServiceKey },
    async (request, reply) => {
      const res = await db.query<{ bucket_name: string; objects: number; bytes: string | number }>(
        `SELECT bucket_name, COUNT(*)::int AS objects, COALESCE(SUM(size_bytes), 0) AS bytes
         FROM _msb_objects WHERE project_id = $1 GROUP BY bucket_name ORDER BY bucket_name ASC`,
        [request.project!.id]
      );
      const totalBytes = res.rows.reduce((sum, r) => sum + Number(r.bytes ?? 0), 0);
      const totalObjects = res.rows.reduce((sum, r) => sum + Number(r.objects ?? 0), 0);
      return reply.send({
        totalObjects,
        totalBytes,
        buckets: res.rows.map((r) => ({ bucket: r.bucket_name, objects: r.objects, bytes: Number(r.bytes ?? 0) })),
      });
    }
  );
}
