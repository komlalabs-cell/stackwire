import { getCanonicalWebUrl,getCanonicalApiUrl } from '../utils/release.js';
import { verifiedGoogleIdentity } from '../utils/login-security.js';
import { createHash } from 'node:crypto';
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import type { ProjectRecord } from '../types.js';
import { generateApiKey, hashPassword, signToken, verifyPassword, verifyToken } from '../utils/crypto.js';
import { sendResendEmail } from '../utils/email.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';
import { restoreSnapshotIntoProject, saveProjectBackupSnapshot } from './backups.js';
import { applyBlueprintToProject, BLUEPRINTS } from '../utils/blueprints.js';

interface DevRow {
  id: string;
  email: string;
  password_hash: string;
  full_name: string;
  plan_tier: 'free' | 'pro' | 'custom';
  email_verified?: boolean;
  verification_token?: string;
  session_epoch:string;
  reset_token?: string;
  reset_token_expires?: string | null;
  created_at: string;
}

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  fullName: z.string().max(80).optional().default(''),
});

function isUnlimitedDemoEmail(email: string): boolean {
  const configured = (process.env.UNLIMITED_DEMO_EMAILS ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return configured.includes(email.toLowerCase().trim());
}

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const createProjectSchema = z.object({
  name: z.string().trim().min(2).max(80),
  category: z.string().trim().min(1).max(40).refine(v=>!/[\x00-\x1F]/.test(v)).optional(),
});

const PLAN_LIMITS = {
  free: {
    priceMonthlyUsd: 0,
    maxProjects: 3,
    inactivityPauseDays: 14,
    maxDbMb: 500,
    maxStorageMb: 1024,
    maxMau: 50000,
    neverPauses: false,
  },
  pro: {
    priceMonthlyUsd: 19,
    maxProjects: 100,
    inactivityPauseDays: 0,
    maxDbMb: 8192,
    maxStorageMb: 102400,
    maxMau: 100000,
    neverPauses: true,
  },
  custom: {
    priceMonthlyUsd: 49,
    maxProjects: 1000,
    inactivityPauseDays: 0,
    maxDbMb: 102400,
    maxStorageMb: 1024000,
    maxMau: 1000000,
    neverPauses: true,
  },
};

export function registerDeveloperRoutes(
  app: FastifyInstance,
  db: DbClient,
  config: AppConfig
) {
  async function requireDevJwt(request: FastifyRequest, reply: FastifyReply): Promise<DevRow | null> {
    const auth = request.headers.authorization;
    if (!auth?.startsWith('Bearer ')) {
      reply.code(401).send({ error: 'Missing developer Bearer token' });
      return null;
    }
    try {
      const decoded = verifyToken(auth.slice(7).trim(), config.jwtSecret);
      if (decoded.projectId !== '__platform_dev__' || decoded.type!=='access') {
        reply.code(401).send({ error: 'Invalid developer token' });
        return null;
      }
      const res = await db.query<DevRow>(`SELECT * FROM _msb_developers WHERE id = $1 LIMIT 1`, [
        decoded.sub,
      ]);
      if (!res.rows[0] || res.rows[0].session_epoch!==(decoded.sid??'')) {
        reply.code(401).send({ error: 'Sign in again' });
        return null;
      }
      return res.rows[0];
    } catch {
      reply.code(401).send({ error: 'Invalid or expired developer token' });
      return null;
    }
  }

  function signDevToken(dev: DevRow) {
    return signToken(
      {
        sub: dev.id, sid:dev.session_epoch,
        projectId: '__platform_dev__',
        email: dev.email,
        role: dev.plan_tier,
        type: 'access',
      },
      config.jwtSecret,
      '7d'
    );
  }

  const deliveryReady=()=>Boolean(config.resendApiKey?.trim() && process.env.RESEND_FROM_EMAIL?.trim());
  function sanitizeDev(dev: DevRow) {
    return {
      id: dev.id,
      email: dev.email,
      fullName: dev.full_name,
      planTier: dev.plan_tier,
      emailVerified: Boolean(dev.email_verified),
      verificationAvailable:deliveryReady(),
      limits: PLAN_LIMITS[dev.plan_tier] ?? PLAN_LIMITS.free,
      createdAt: dev.created_at,
    };
  }

  app.post('/v1/dev/signup', async (request, reply) => {
    const parsed = signupSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
    }
    const id = randomUUID();
    const email = parsed.data.email.toLowerCase().trim();
    const initialTier='free';
    const verificationToken = randomBytes(20).toString('hex');
    const origin=getCanonicalWebUrl();
    const verifyLink = `${origin}/dashboard#verifyToken=${encodeURIComponent(verificationToken)}`;

    try {
      const res = await db.query<DevRow>(
        `INSERT INTO _msb_developers (id, email, password_hash, full_name, plan_tier, email_verified, verification_token,verify_until)
         VALUES ($1, $2, $3, $4, $5, FALSE, $6,NOW()+interval '1 day')
         RETURNING *`,
        [id, email, hashPassword(parsed.data.password), parsed.data.fullName.trim(), initialTier, digest(verificationToken)]
      );
      const dev = res.rows[0];
      const mail = await sendResendEmail(deliveryReady()?config.resendApiKey:undefined, {
        to: email,
        subject: 'Confirm your Stackwire Studio email',
        text: `Welcome to Stackwire Studio!\n\nClick the link below to verify your email address:\n${verifyLink}\n\nOr paste this verification token in Studio:\n${verificationToken}`,
      });
      return reply.code(201).send({
        developer: sanitizeDev(dev),
        token: signDevToken(dev),
        verificationEmailSent: mail.sent,
  
      });
    } catch (err: any) {
      if (err?.code === '23505') {
        return reply.code(409).send({ error: 'Developer account already exists' });
      }
      throw err;
    }
  });

  app.post('/v1/dev/verify-email', async (request, reply) => {
    const { token = '' } = (request.body ?? {}) as { token?: string };
    if (typeof token!=='string' || !token.trim()) {
      return reply.code(400).send({ error: 'Verification token is required' });
    }
    const res = await db.query<DevRow>(
      `UPDATE _msb_developers
       SET email_verified = TRUE, verification_token = ''
       WHERE verification_token = $1 AND verify_until>NOW()
       RETURNING *`,
      [digest(token.trim())]
    );
    if (!res.rows[0]) {
      return reply.code(400).send({ error: 'Invalid or already used verification token' });
    }
    const upgraded = res.rows[0].email_verified && isUnlimitedDemoEmail(res.rows[0].email) && res.rows[0].plan_tier !== 'custom'
      ? (await db.query<DevRow>(`UPDATE _msb_developers SET plan_tier = 'custom' WHERE id = $1 RETURNING *`, [res.rows[0].id])).rows[0]
      : res.rows[0];
    return reply.send({ verified: true, developer: sanitizeDev(upgraded) });
  });

  app.post('/v1/dev/resend-verification', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    if (dev.email_verified) {
      return reply.send({ alreadyVerified: true });
    }
    if(!deliveryReady()) return reply.code(503).send({error:'Email delivery needs a Resend API key and verified sender on the Stackwire API.'});
    const reservation=await db.query(
      `UPDATE _msb_developers SET verification_requested_at=NOW()
       WHERE id=$1 AND NOT email_verified AND (verification_requested_at IS NULL OR
       verification_requested_at<NOW()-interval '60 seconds') RETURNING id`,[dev.id]);
    if(!reservation.rowCount) return reply.header('Retry-After','60').code(429).send({error:'Wait one minute before requesting another link.'});
    const verificationToken=randomBytes(20).toString('hex');
    const link=getCanonicalWebUrl()+'/dashboard#verifyToken='+verificationToken;
    const mail=await sendResendEmail(config.resendApiKey,{
      to:dev.email,subject:'Confirm your Stackwire Studio email',
      text:'Confirm your email within 24 hours. Open this link in Studio.\n\n'+link+'\n\nOr paste this code into Studio.\n'+verificationToken
    });
    if(!mail.sent) return reply.code(502).send({error:'The mail service did not confirm sending. Check the sender domain and key. Your previous link is still valid until it expires.'});
    const updated=await db.query(
      `UPDATE _msb_developers SET verification_token=$1, verify_until=NOW()+interval '1 day'
       WHERE id=$2 AND NOT email_verified RETURNING id`,[digest(verificationToken),dev.id]);
    return reply.send(updated.rowCount?{sent:true}:{alreadyVerified:true});
  });

  app.post('/v1/dev/request-reset', async (request, reply) => {
    const { email = '' } = (request.body ?? {}) as { email?: string };
    if (!config.resendApiKey) return reply.code(503).send({error:'Password recovery requires configured email delivery'});
    const cleanEmail = typeof email==='string'?email.toLowerCase().trim():'';
    if (!cleanEmail) {
      return reply.code(400).send({ error: 'Email is required' });
    }
    const res = await db.query<DevRow>(`SELECT * FROM _msb_developers WHERE email = $1 LIMIT 1`, [cleanEmail]);
    if (!res.rows[0]) {
      return reply.send({ sent: true });
    }
    const resetToken = randomBytes(24).toString('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await db.query(
      `UPDATE _msb_developers SET reset_token = $1, reset_token_expires = $2 WHERE id = $3`,
      [digest(resetToken), expires, res.rows[0].id]
    );
    const mail = await sendResendEmail(config.resendApiKey, {
      to: cleanEmail,
      subject: 'Reset your Stackwire Studio password',
      text: `Your Stackwire password reset token (valid for 1 hour):\n${resetToken}`,
    });
    if (!mail.sent) await db.query("UPDATE _msb_developers SET reset_token='',reset_token_expires=NULL WHERE id=$1 AND reset_token=$2",[res.rows[0].id,digest(resetToken)]);
    return reply.send({sent:true});
  });

  app.post('/v1/dev/reset-password', async (request, reply) => {
    const parsed = z
      .object({
        token: z.string().min(6),
        newPassword: z.string().min(6).max(128),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Valid token and password (min 6 chars) are required' });
    }
    const token=digest(parsed.data.token.trim());
    const valid=await db.query('SELECT id FROM _msb_developers WHERE reset_token=$1 AND reset_token_expires>NOW()',[token]);
    if (!valid.rows.length) return reply.code(400).send({error:'Invalid or expired reset token'});
    const changed=await db.query(`UPDATE _msb_developers SET password_hash=$1, reset_token='',reset_token_expires=NULL,session_epoch=$2
      WHERE reset_token=$3 AND reset_token_expires>NOW() RETURNING id`,[hashPassword(parsed.data.newPassword),randomUUID(),token]);
    if (!changed.rows.length) return reply.code(400).send({error:'Invalid or expired reset token'});
    return reply.send({ reset: true });
  });

  app.post('/v1/dev/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation failed' });
    }
    const res = await db.query<DevRow>(`SELECT * FROM _msb_developers WHERE email = $1 LIMIT 1`, [
      parsed.data.email.toLowerCase().trim(),
    ]);
    const dev = res.rows[0];
    if (!dev || !verifyPassword(parsed.data.password, dev.password_hash)) {
      return reply.code(401).send({ error: 'Invalid email or password' });
    }
    return reply.send({ developer: sanitizeDev(dev), token: signDevToken(dev) });
  });

  app.get('/v1/dev/me', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    return reply.send({ developer: sanitizeDev(dev) });
  });

  app.get('/v1/dev/projects', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const res = await db.query<ProjectRecord>(
      `SELECT id, name, slug, category, anon_key, service_key, plan_tier, never_pauses, single_device_auth, created_at
       FROM _msb_projects
       WHERE developer_id = $1
       ORDER BY created_at DESC`,
      [dev.id]
    );
    return reply.send({
      projects: res.rows.map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        category: p.category,
        anonKey: p.anon_key,
        serviceKey: p.service_key,
        planTier: p.plan_tier ?? dev.plan_tier,
        neverPauses: p.never_pauses ?? true,
        singleDeviceAuth: p.single_device_auth ?? false,
        createdAt: p.created_at,
      })),
    });
  });

  app.post('/v1/dev/projects', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const parsed = createProjectSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation failed' });
    }

    const limit = PLAN_LIMITS[dev.plan_tier] ?? PLAN_LIMITS.free;
    const id = randomUUID();
    const baseSlug = parsed.data.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 35);
    const slug = `${baseSlug || 'app'}-${id.slice(0, 6)}`;
    const anonKey = generateApiKey('msb_anon');
    const serviceKey = generateApiKey('msb_service');

    const neverPauses = dev.plan_tier !== 'free';
    const p=await db.transaction(async tx=>{
      await tx.query('SELECT id FROM _msb_developers WHERE id=$1 FOR UPDATE',[dev.id]);
      const count=await tx.query<{n:number}>('SELECT count(*)::int AS n FROM _msb_projects WHERE developer_id=$1',[dev.id]);
      if(count.rows[0].n>=limit.maxProjects) return null;
      const result=await tx.query<ProjectRecord>(
        `INSERT INTO _msb_projects (id,name,slug,anon_key,service_key,plan_tier,never_pauses,developer_id,category)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [id,parsed.data.name,slug,anonKey,serviceKey,dev.plan_tier,neverPauses,dev.id,parsed.data.category??'Uncategorized']);
      await tx.exec(`CREATE SCHEMA ${quoteIdent(projectSchemaName(id),'schema')}`);
      return result.rows[0];
    });
    if(!p) return reply.code(402).send({error:`Your ${dev.plan_tier} plan allows ${limit.maxProjects} projects. Open an existing project or review your plan.`});
    return reply.code(201).send({
      project: {
        id: p.id,
        name: p.name,
        slug: p.slug,
        category: p.category,
        anonKey: p.anon_key,
        serviceKey: p.service_key,
        planTier: p.plan_tier ?? dev.plan_tier,
        neverPauses: p.never_pauses ?? true,
        singleDeviceAuth: false,
        createdAt: p.created_at,
      },
    });
  });

  app.get('/v1/dev/projects/:id/usage', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id } = request.params as { id: string };

    const projRes = await db.query<ProjectRecord>(
      `SELECT id, plan_tier FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!projRes.rows[0]) {
      return reply.code(404).send({ error: 'Project not found' });
    }

    const [tables, users, objects, funcs, logs] = await Promise.all([
      db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM _msb_tables WHERE project_id = $1`, [id]),
      db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM _msb_users WHERE project_id = $1`, [id]),
      db.query<{ bytes: number }>(
        `SELECT COALESCE(SUM(size_bytes), 0)::double precision AS bytes FROM _msb_objects WHERE project_id = $1`,
        [id]
      ),
      db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM _msb_functions WHERE project_id = $1`, [id]),
      db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM _msb_logs WHERE project_id = $1`, [id]),
    ]);

    const tier = (projRes.rows[0].plan_tier as 'free' | 'pro' | 'custom') ?? 'free';
    return reply.send({
      planTier: tier,
      limits: PLAN_LIMITS[tier] ?? PLAN_LIMITS.free,
      usage: {
        tablesCount: tables.rows[0]?.c ?? 0,
        usersCount: users.rows[0]?.c ?? 0,
        storageBytes: objects.rows[0]?.bytes ?? 0,
        functionsCount: funcs.rows[0]?.c ?? 0,
        apiRequests: logs.rows[0]?.c ?? 0,
      },
    });
  });

  app.post('/v1/dev/upgrade', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { planTier = 'pro' } = (request.body ?? {}) as { planTier?: 'free' | 'pro' | 'custom' };
    if (planTier!=='free') return reply.code(403).send({error:'Paid plans require confirmed payment'});
    await db.query(`UPDATE _msb_developers SET plan_tier = $1 WHERE id = $2`, [planTier, dev.id]);
    await db.query(`UPDATE _msb_projects SET plan_tier = $1 WHERE developer_id = $2`, [planTier, dev.id]);
    return reply.send({
      upgraded: true,
      planTier,
      limits: PLAN_LIMITS[planTier] ?? PLAN_LIMITS.pro,
    });
  });

  app.get('/v1/dev/orders', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const res = await db.query(
      `SELECT id, order_number, items, total_amount, currency, status, payment_method, payment_reference, receipt_brand_name, created_at
       FROM _msb_orders
       WHERE LOWER(customer_email) = $1
       ORDER BY created_at DESC`,
      [dev.email.toLowerCase()]
    );
    return reply.send({ orders: res.rows });
  });

  app.get('/v1/dev/google', async (request, reply) => {
    const { redirectTo = '' } = (request.query ?? {}) as { redirectTo?: string };
    if (redirectTo && redirectTo!==getCanonicalWebUrl()+'/dashboard') return reply.code(400).send({error:'Use the configured dashboard URL'});
    const sRes = await db.query<{ google_client_id: string }>(
      `SELECT google_client_id FROM _msb_site_settings WHERE id = 1`
    );
    const clientId = process.env.GOOGLE_CLIENT_ID || sRes.rows[0]?.google_client_id || '';
    if (!clientId) {
      if (redirectTo) {
        const errUrl = new URL(redirectTo);
        errUrl.searchParams.set('authError', 'Google Sign-In is not configured yet. Please sign in with Email & Password or configure Google OAuth in Admin Settings.');
        return reply.redirect(errUrl.toString());
      }
      return reply.code(400).send({
        error: 'Google OAuth Client ID is not configured yet. Add it in Admin Settings.',
      });
    }
    const callbackUrl = `${getCanonicalApiUrl(request)}/v1/dev/google/callback`;
    const state=randomBytes(32).toString('base64url'), browser=randomBytes(32).toString('base64url');
    await db.query('DELETE FROM _msb_dev_states WHERE expires_at<NOW()');
    await db.query('INSERT INTO _msb_dev_states(digest,destination) VALUES ($1,$2)',[digest(state+':'+browser),redirectTo]);
    reply.header('Set-Cookie','__Host-sw_dev='+browser+'; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=300');
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', callbackUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    return reply.redirect(url.toString());
  });

  app.get('/v1/dev/google/callback', async (request, reply) => {
    const { code = '', state = '' } = (request.query ?? {}) as { code?: string; state?: string };
    if (!code) return reply.code(400).send({ error: 'Missing Google OAuth code' });

    const browser=request.headers.cookie?.match(/(?:^|; *)__Host-sw_dev=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
    if (!browser || typeof state!=='string' || state.length!==43) return reply.code(400).send({error:'Invalid OAuth state'});
    const login=(await db.query<{destination:string}>('DELETE FROM _msb_dev_states WHERE digest=$1 AND expires_at>NOW() RETURNING destination',
      [digest(state+':'+browser)])).rows[0];
    if (!login || (login.destination && login.destination!==getCanonicalWebUrl()+'/dashboard'))
      return reply.code(400).send({error:'Invalid or expired OAuth state'});
    const redirectTo=login.destination;
    reply.header('Set-Cookie','__Host-sw_dev=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    const sRes = await db.query<{ google_client_id: string; google_client_secret: string }>(
      `SELECT google_client_id, google_client_secret FROM _msb_site_settings WHERE id = 1`
    );
    const clientId = process.env.GOOGLE_CLIENT_ID || sRes.rows[0]?.google_client_id || '';
    const clientSecret =
      process.env.GOOGLE_CLIENT_SECRET || sRes.rows[0]?.google_client_secret || '';
    const callbackUrl = `${getCanonicalApiUrl(request)}/v1/dev/google/callback`;

    const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: callbackUrl,
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenResp.ok) return reply.code(401).send({ error: 'Google token exchange failed' });
    const tokenJson = (await tokenResp.json()) as { id_token?: string };
    const infoResp = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(
        tokenJson.id_token ?? ''
      )}`
    );
    if (!infoResp.ok) return reply.code(401).send({ error: 'Google ID token invalid' });
    const profile = (await infoResp.json()) as { email?: string; name?: string };
    if (!profile.email || !verifiedGoogleIdentity(profile,clientId)) return reply.code(400).send({ error: 'Google account missing email' });

    const email = profile.email.toLowerCase().trim();
    const existing = await db.query<DevRow>(`SELECT * FROM _msb_developers WHERE email = $1 LIMIT 1`, [
      email,
    ]);
    let dev = existing.rows[0];
    if (!dev) {
      const inserted = await db.query<DevRow>(
        `INSERT INTO _msb_developers (id, email, password_hash, full_name, plan_tier)
         VALUES ($1, $2, $3, $4, 'free')
         RETURNING *`,
        [randomUUID(), email, hashPassword(randomBytes(24).toString('hex')), profile.name ?? '']
      );
      dev = inserted.rows[0];
    }

    if (!dev.email_verified) {
      dev=(await db.query<DevRow>("UPDATE _msb_developers SET email_verified=TRUE,verification_token='',verify_until=NULL WHERE id=$1 RETURNING *",[dev.id])).rows[0];
    }
    const token = signDevToken(dev);
    if (redirectTo) {
      const dest = new URL(redirectTo);
      dest.hash=new URLSearchParams({devToken:token}).toString();
      return reply.redirect(dest.toString());
    }
    return reply.send({ developer: sanitizeDev(dev), token });
  });

  app.patch('/v1/dev/projects/:id', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id } = request.params as { id: string };
    const parsed = createProjectSchema.partial().refine(v=>v.name!==undefined || v.category!==undefined).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Use a 2–80 character project name or a 1–40 character category.' });
    }
    const res = await db.query<ProjectRecord>(
      `UPDATE _msb_projects SET name = COALESCE($1,name), category = COALESCE($4,category)
       WHERE id = $2 AND developer_id = $3
       RETURNING id, name, slug, category, anon_key, service_key, plan_tier, never_pauses, single_device_auth, created_at`,
      [parsed.data.name??null, id, dev.id, parsed.data.category??null]
    );
    const p = res.rows[0];
    if (!p) return reply.code(404).send({ error: 'Project not found' });
    return reply.send({
      project: {
        id: p.id,
        name: p.name,
        slug: p.slug,
        category: p.category,
        anonKey: p.anon_key,
        serviceKey: p.service_key,
        planTier: p.plan_tier ?? 'free',
        neverPauses: p.never_pauses ?? true,
        singleDeviceAuth: Boolean(p.single_device_auth),
        createdAt: p.created_at,
      },
    });
  });

  app.post('/v1/dev/projects/:id/rotate-keys', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id } = request.params as { id: string };
    const { target = 'service' } = (request.body ?? {}) as { target?: 'anon' | 'service' | 'both' };

    const existing = await db.query<ProjectRecord>(
      `SELECT id, anon_key, service_key FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!existing.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    const newAnon =
      target === 'anon' || target === 'both' ? generateApiKey('msb_anon') : existing.rows[0].anon_key;
    const newService =
      target === 'service' || target === 'both'
        ? generateApiKey('msb_service')
        : existing.rows[0].service_key;

    const res = await db.query<ProjectRecord>(
      `UPDATE _msb_projects SET anon_key = $1, service_key = $2
       WHERE id = $3 AND developer_id = $4
       RETURNING id, name, slug, category, anon_key, service_key, plan_tier, never_pauses, single_device_auth, created_at`,
      [newAnon, newService, id, dev.id]
    );
    const p = res.rows[0];
    return reply.send({
      project: {
        id: p.id,
        name: p.name,
        slug: p.slug,
        category: p.category,
        anonKey: p.anon_key,
        serviceKey: p.service_key,
        planTier: p.plan_tier ?? 'free',
        neverPauses: p.never_pauses ?? true,
        singleDeviceAuth: Boolean(p.single_device_auth),
        createdAt: p.created_at,
      },
    });
  });

  app.delete('/v1/dev/projects/:id', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id } = request.params as { id: string };

    const existing = await db.query<{ id: string }>(
      `SELECT id FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!existing.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    await db.exec(`DROP SCHEMA IF EXISTS ${quoteIdent(projectSchemaName(id), 'schema')} CASCADE`);
    await db.query(`DELETE FROM _msb_logs WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM _msb_functions WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM _msb_storage_blobs WHERE project_id = $1`, [id]).catch(() => {});
    await db.query(`DELETE FROM _msb_objects WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM _msb_buckets WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM _msb_users WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM _msb_tables WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM _msb_projects WHERE id = $1 AND developer_id = $2`, [id, dev.id]);

    return reply.send({ deleted: id });
  });

  app.get('/v1/dev/projects/:id/export', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id } = request.params as { id: string };
    const projRes = await db.query(
      `SELECT id, name, slug, plan_tier, never_pauses, single_device_auth, created_at
       FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!projRes.rows[0]) {
      return reply.code(404).send({ error: 'Project not found' });
    }

    const tablesRes = await db.query<{ name: string; schema_def: unknown }>(
      `SELECT name, schema_def FROM _msb_tables WHERE project_id = $1`,
      [id]
    );
    const policiesRes = await db.query(
      `SELECT table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column
       FROM _msb_policies WHERE project_id = $1`,
      [id]
    );
    const functionsRes = await db.query(
      `SELECT slug, description, code, is_active FROM _msb_functions WHERE project_id = $1`,
      [id]
    );
    const schemaIdent = quoteIdent(projectSchemaName(id), 'schema');
    const data: Record<string, unknown[]> = {};
    for (const tbl of tablesRes.rows) {
      const tableIdent = quoteIdent(tbl.name, 'table name');
      const rowsRes = await db.query(`SELECT * FROM ${schemaIdent}.${tableIdent}`);
      data[tbl.name] = rowsRes.rows;
    }

    return reply.send({
      exportedAt: new Date().toISOString(),
      project: projRes.rows[0],
      tables: tablesRes.rows,
      policies: policiesRes.rows,
      functions: functionsRes.rows,
      data,
    });
  });

  app.get('/v1/dev/projects/:id/backups', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id } = request.params as { id: string };
    const own = await db.query(
      `SELECT id FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!own.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    const res = await db.query(
      `SELECT id, label, source, size_bytes, created_at
       FROM _msb_backups
       WHERE project_id = $1
       ORDER BY created_at DESC`,
      [id]
    );
    return reply.send({ backups: res.rows });
  });

  app.post('/v1/dev/projects/:id/backups', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id } = request.params as { id: string };
    const own = await db.query(
      `SELECT id FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!own.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    const body = (request.body ?? {}) as { label?: string };
    const label = (body.label?.trim() || `Manual snapshot (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`).slice(0, 80);
    const saved = await saveProjectBackupSnapshot(db, id, label, 'manual');
    return reply.code(201).send({ backup: saved });
  });

  app.get('/v1/dev/projects/:id/backups/:backupId/download', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id, backupId } = request.params as { id: string; backupId: string };
    const own = await db.query(
      `SELECT id FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!own.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    const res = await db.query<{ snapshot: unknown }>(
      `SELECT snapshot FROM _msb_backups WHERE id = $1 AND project_id = $2 LIMIT 1`,
      [backupId, id]
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'Backup not found' });
    return reply.send(res.rows[0].snapshot);
  });

  app.delete('/v1/dev/projects/:id/backups/:backupId', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id, backupId } = request.params as { id: string; backupId: string };
    const own = await db.query(
      `SELECT id FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!own.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    await db.query(`DELETE FROM _msb_backups WHERE id = $1 AND project_id = $2`, [backupId, id]);
    return reply.send({ deleted: backupId });
  });

  app.post('/v1/dev/projects/:id/backups/:backupId/restore', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id, backupId } = request.params as { id: string; backupId: string };
    const own = await db.query(
      `SELECT id FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!own.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    const bRes = await db.query<{ snapshot: any }>(
      `SELECT snapshot FROM _msb_backups WHERE id = $1 AND project_id = $2 LIMIT 1`,
      [backupId, id]
    );
    const snap = bRes.rows[0]?.snapshot;
    if (!snap) return reply.code(404).send({ error: 'Backup snapshot not found' });

    const report = await restoreSnapshotIntoProject(db, snap, id);
    return reply.send({ restored:true, backupId, tablesRestored:report.restoredTables, report });
  });

  app.get('/v1/blueprints', async (_request, reply) => {
    return reply.send({
      blueprints: BLUEPRINTS.map((b) => ({
        slug: b.slug,
        name: b.name,
        description: b.description,
        tables: b.tables.map((t) => t.name),
      })),
    });
  });

  app.post('/v1/dev/projects/:id/blueprints/:slug', async (request, reply) => {
    const dev = await requireDevJwt(request, reply);
    if (!dev) return;
    const { id, slug } = request.params as { id: string; slug: string };
    const own = await db.query(
      `SELECT id FROM _msb_projects WHERE id = $1 AND developer_id = $2 LIMIT 1`,
      [id, dev.id]
    );
    if (!own.rows[0]) return reply.code(404).send({ error: 'Project not found' });

    const result = await applyBlueprintToProject(db, id, slug);
    if (!result) return reply.code(404).send({ error: `Blueprint "${slug}" not found` });
    return reply.code(201).send(result);
  });
}

