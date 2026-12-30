import { allowedDestination, verifiedGoogleIdentity, consumeRecovery } from '../utils/login-security.js';
import { profiles } from '../middleware/session.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { DbClient, DbConnection } from '../db/client.js';
import { enforceAuthProviderEnabled, type AuthProviderKey } from '../utils/auth-providers.js';
import { hashPassword, signToken, verifyLoginPassword, verifyToken } from '../utils/crypto.js';
import { getCanonicalApiUrl } from '../utils/release.js';
import { verifyTotpCode } from '../utils/totp.js';
import { recordAuthLog } from './auth-advanced.js';

interface UserRow {
  id: string;
  project_id: string;
  email: string;
  password_hash: string;
  role: string;
  metadata: Record<string, unknown>;
  phone?: string;
  email_verified?: boolean;
  phone_verified?: boolean;
  is_disabled?: boolean;
  last_login_at?: string | null;
  provider?: string;
  mfa_enabled?: boolean;
  totp_secret?: string;
  recovery_codes_hash?: string[];
  created_at: string;
}

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  metadata: z.record(z.unknown()).optional(),
  role: z.string().min(2).max(40).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  totpCode: z.string().min(6).max(20).optional(),
  recoveryCode: z.string().min(6).max(32).optional(),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(1),
});

function sanitizeUser(user: Omit<UserRow,'password_hash'>) {
  return {
    id: user.id,
    projectId: user.project_id,
    email: user.email,
    phone: user.phone ?? '',
    role: user.role,
    metadata: user.metadata,
    emailVerified: Boolean(user.email_verified),
    phoneVerified: Boolean(user.phone_verified),
    isDisabled: Boolean(user.is_disabled),
    lastLoginAt: user.last_login_at ?? null,
    provider: user.provider ?? 'email',
    mfaEnabled: Boolean(user.mfa_enabled),
    createdAt: user.created_at,
  };
}

async function issueTokens(user: UserRow, jwtSecret: string, db: DbClient) {
  return db.transaction(tx=>writeSession(user,jwtSecret,tx));
}
async function writeSession(user: UserRow, jwtSecret: string, db: DbConnection) {
  const sid = randomUUID();
  const active=await db.query(`UPDATE _msb_users SET active_session_id=$1,last_login_at=NOW()
    WHERE id=$2 AND project_id=$3 AND NOT is_disabled AND password_hash=$4 RETURNING id`,
    [sid,user.id,user.project_id,user.password_hash]);
  if(!active.rows.length) throw Object.assign(new Error('Account changed. Sign in again.'),{statusCode:401});
  const accessToken = signToken(
    {
      sub: user.id,
      projectId: user.project_id,
      email: user.email,
      role: user.role,
      sid,
      type: 'access',
    },
    jwtSecret,
    '1h'
  );
  const refreshToken = signToken(
    {
      sub: user.id,
      projectId: user.project_id,
      email: user.email,
      role: user.role,
      sid,
      type: 'refresh',
    },
    jwtSecret,
    '30d'
  );
  const refreshHash = createHash('sha256').update(refreshToken).digest('hex');
  const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await db
    .query(
      `INSERT INTO _msb_auth_sessions (id, project_id, user_id, refresh_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [sid, user.project_id, user.id, refreshHash, expiresAt]
    );
  return { accessToken, refreshToken };
}

export function registerAuthRoutes(
  app: FastifyInstance,
  db: DbClient,
  config: AppConfig,
  middleware: {
    requireProjectKey: (req: any, rep: any) => Promise<unknown>;
    requireServiceKey: (req: any, rep: any) => Promise<unknown>;
    requireUserJwt: (req: any, rep: any) => Promise<unknown>;
  }
) {
  app.post(
    '/v1/auth/signup',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const parsed = signupSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      const projectId = request.project!.id;
      const enabled = await enforceAuthProviderEnabled(db, projectId, 'email', reply, async () => {
        await recordAuthLog(db, { projectId, eventType: 'signup_blocked', ipAddress: request.ip, status: 'provider_disabled', detail: 'provider=email' });
      });
      if (!enabled) return;

      const email = parsed.data.email.toLowerCase().trim();
      const role =
        request.keyRole === 'service' && parsed.data.role ? parsed.data.role : 'authenticated';

      const id = randomUUID();
      const passwordHash = hashPassword(parsed.data.password);
      const metadata = JSON.stringify(parsed.data.metadata ?? {});

      try {
        const res = await db.query<UserRow>(
          `INSERT INTO _msb_users (id, project_id, email, password_hash, role, metadata)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           RETURNING *`,
          [id, projectId, email, passwordHash, role, metadata]
        );
        const user = res.rows[0];
        const tokens = await issueTokens(user, config.jwtSecret, db);
        return reply.code(201).send({ user: sanitizeUser(user), ...tokens });
      } catch (err: any) {
        if (err?.code === '23505') {
          return reply.code(409).send({ error: 'User with this email already exists' });
        }
        throw err;
      }
    }
  );

  app.post(
    '/v1/auth/login',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const parsed = loginSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      const projectId = request.project!.id;
      const enabled = await enforceAuthProviderEnabled(db, projectId, 'email', reply, async () => {
        await recordAuthLog(db, { projectId, eventType: 'login_blocked', ipAddress: request.ip, status: 'provider_disabled', detail: 'provider=email' });
      });
      if (!enabled) return;

      const email = parsed.data.email.toLowerCase().trim();

      const res = await db.query<UserRow>(
        `SELECT * FROM _msb_users
         WHERE project_id = $1 AND email = $2
         LIMIT 1`,
        [projectId, email]
      );
      const user = res.rows[0];
      if (!user || !(await verifyLoginPassword(parsed.data.password, user.password_hash))) {
        return reply.code(401).send({ error: 'Invalid email or password' });
      }
      if (user.is_disabled) {
        return reply.code(403).send({ error: 'Account has been disabled' });
      }

      if (user.mfa_enabled) {
        let mfaPassed = false;
        if (parsed.data.totpCode && user.totp_secret && verifyTotpCode(user.totp_secret, parsed.data.totpCode)) {
          mfaPassed = true;
        } else if (parsed.data.recoveryCode && Array.isArray(user.recovery_codes_hash)) {
          mfaPassed = await consumeRecovery(db,user.id,parsed.data.recoveryCode);
        }
        if (!mfaPassed) {
          const mfaChallengeToken = signToken(
            { sub: user.id, projectId: user.project_id, email: user.email, role: user.role, type: 'mfa_challenge' },
            config.jwtSecret,
            '5m'
          );
          await recordAuthLog(db, {
            projectId,
            userId: user.id,
            eventType: 'mfa_challenge_issued',
            recipient: email,
            ipAddress: request.ip,
          });
          return reply.send({
            mfaRequired: true,
            mfaChallengeToken,
            factors: ['totp', 'recovery_code'],
            user: sanitizeUser(user),
          });
        }
      }

      const tokens = await issueTokens(user, config.jwtSecret, db);
      return reply.send({ user: sanitizeUser(user), ...tokens });
    }
  );

  app.post(
    '/v1/auth/refresh',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const parsed = refreshSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      try {
        const decoded = verifyToken(parsed.data.refreshToken, config.jwtSecret);
        if (decoded.type !== 'refresh' || decoded.projectId !== request.project!.id) {
          return reply.code(401).send({ error: 'Invalid refresh token' });
        }

        const res = await db.query<UserRow>(
          `SELECT * FROM _msb_users
           WHERE id = $1 AND project_id = $2
           LIMIT 1`,
          [decoded.sub, decoded.projectId]
        );
        const user = res.rows[0];
        if (!user) {
          return reply.code(401).send({ error: 'User no longer exists' });
        }
        if (user.is_disabled) {
          return reply.code(403).send({ error: 'Account has been disabled' });
        }

        const refreshHash = createHash('sha256').update(parsed.data.refreshToken).digest('hex');
        const tokens = await db.transaction(async tx=>{
          // Match password-reset lock order. Serialize rotation with single-device sign-in.
          const owner=await tx.query(
            'SELECT id FROM _msb_users WHERE id=$1 AND project_id=$2 AND NOT is_disabled FOR UPDATE',
            [user.id,user.project_id]);
          if(!owner.rows.length) return null;
          const consumed = await tx.query(
            `UPDATE _msb_auth_sessions SET revoked_at=NOW()
             WHERE project_id=$1 AND user_id=$2 AND refresh_hash=$3 AND id=$4
             AND revoked_at IS NULL AND expires_at>NOW()
             AND (NOT $5::boolean OR id::text=(SELECT active_session_id FROM _msb_users WHERE id=$2))
             RETURNING id`,
            [decoded.projectId,user.id,refreshHash,decoded.sid ?? null,Boolean(request.project!.single_device_auth)]
          );
          if (!consumed.rows.length) return null;
          return writeSession(user,config.jwtSecret,tx);
        }).catch((error:any)=>{
          if(error.statusCode===401) return null;
          return 'unavailable' as const;
        });
        if(tokens==='unavailable') return reply.header('Retry-After','2').code(503).send({error:'Session renewal temporarily unavailable'});
        if (!tokens) return reply.code(401).send({error:'Session has been revoked or expired'});
        return reply.send({ user: sanitizeUser(user), ...tokens });
      } catch {
        return reply.code(401).send({ error: 'Invalid or expired refresh token' });
      }
    }
  );

  app.get(
    '/v1/auth/me',
    { preHandler: middleware.requireUserJwt },
    async (request, reply) => {
      reply.header('Cache-Control','private, no-store');
      const profile=profiles.get(request);
      if(!profile)return reply.code(401).send({error:'Active session required'});
      return reply.send({ user: sanitizeUser(profile) });
    }
  );

  app.get(
    '/v1/auth/users',
    { preHandler: middleware.requireServiceKey },
    async (request, reply) => {
      reply.header('Cache-Control','private, no-store');
      const query=request.query as Record<string,string>;
      const fields='id,project_id,email,phone,role,metadata,email_verified,phone_verified,is_disabled,last_login_at,provider,mfa_enabled,created_at';
      const pid=request.project!.id;
      if(query.page===undefined && query.limit===undefined && query.search===undefined && query.status===undefined){
        // Existing SDK clients expect an unpaginated list.
        const res=await db.query<UserRow>(`SELECT ${fields} FROM _msb_users WHERE project_id=$1 ORDER BY created_at DESC,id DESC`,[pid]);
        return reply.send({users:res.rows.map(sanitizeUser)});
      }
      const params=z.object({
        page:z.coerce.number().int().min(1).max(1000000).default(1),
        limit:z.coerce.number().int().min(1).max(500).default(100),
        search:z.string().trim().max(200).default(''),
        status:z.enum(['all','active','disabled','mfa']).default('all')
      }).safeParse(query);
      if(!params.success)return reply.code(400).send({error:'Invalid pagination or user filter'});
      const {page,limit,search,status}=params.data;
      const filter=`($2='' OR strpos(lower(email),lower($2))>0 OR strpos(lower(phone),lower($2))>0 OR strpos(lower(role),lower($2))>0)
        AND ($3='all' OR ($3='active' AND NOT is_disabled) OR ($3='disabled' AND is_disabled) OR ($3='mfa' AND mfa_enabled))`;
      const values=[pid,search,status];
      const counts=await db.query(`SELECT count(*)::int AS total,
        count(*) FILTER(WHERE is_disabled)::int AS disabled,
        count(*) FILTER(WHERE mfa_enabled)::int AS mfa,
        count(*) FILTER(WHERE ${filter})::int AS matched FROM _msb_users WHERE project_id=$1`,values);
      const rows=await db.query<UserRow>(`SELECT ${fields} FROM _msb_users WHERE project_id=$1 AND ${filter}
        ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5`,[...values,limit,(page-1)*limit]);
      return reply.send({users:rows.rows.map(sanitizeUser),page,limit,...counts.rows[0]});
    }
  );

  app.post(
    '/v1/auth/request-reset',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const { email } = (request.body ?? {}) as { email?: string };
      if (!await enforceAuthProviderEnabled(db,request.project!.id,'email',reply)) return;
      if (typeof email!=='string' || !email || email.length>320) {
        return reply.code(400).send({ error: 'email is required' });
      }
      const normalized = email.toLowerCase().trim();
      const userRes = await db.query<{ id: string }>(
        `SELECT id FROM _msb_users WHERE project_id = $1 AND email = $2 LIMIT 1`,
        [request.project!.id, normalized]
      );
      if (!userRes.rows[0]) {
        return reply.send({ sent: true });
      }

      if (!config.resendApiKey && request.keyRole !== 'service') return reply.send({sent:true});
      const rawToken = randomBytes(24).toString('base64url');
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();

      await db.query(
        `INSERT INTO _msb_auth_tokens (id, project_id, user_id, token_hash, token_type, expires_at)
         VALUES ($1, $2, $3, $4, 'password_reset', $5)`,
        [randomUUID(), request.project!.id, userRes.rows[0].id, tokenHash, expiresAt]
      );

      if (config.resendApiKey) {
        await fetch('https://api.resend.com/emails', {
          method: 'POST', signal: AbortSignal.timeout(8000), redirect:'error',
          headers: {
            Authorization: `Bearer ${config.resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: 'onboarding@resend.dev',
            to: normalized,
            subject: 'Password Reset Code',
            text: `Your password reset token: ${rawToken}`,
          }),
        }).catch(() => {});
      }

      return reply.send({
        sent: true,
        ...(request.keyRole === 'service' ? { resetToken: rawToken } : {}),
      });
    }
  );

  app.post(
    '/v1/auth/reset-password',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const { token, newPassword } = (request.body ?? {}) as {
        token?: string;
        newPassword?: string;
      };
      if (!await enforceAuthProviderEnabled(db,request.project!.id,'email',reply)) return;
      if (typeof token!=='string' || !token || typeof newPassword!=='string' || newPassword.length<6 || newPassword.length>128) {
        return reply.code(400).send({error:'Valid token and password (6–128 characters) required'});
      }
      const projectId=request.project!.id;
      const digest=createHash('sha256').update(token).digest('hex');
      const reset=await db.transaction(async tx=>{
        const user=(await tx.query<{id:string}>(`
          SELECT id FROM _msb_users WHERE project_id=$1 AND NOT is_disabled AND id IN
          (SELECT user_id FROM _msb_auth_tokens WHERE project_id=$1 AND token_hash=$2
          AND token_type='password_reset' AND expires_at>NOW()) FOR UPDATE`,[projectId,digest])).rows[0];
        if (!user) return false;
        const consumed=await tx.query(`DELETE FROM _msb_auth_tokens WHERE project_id=$1 AND user_id=$2
          AND token_type='password_reset' AND token_hash=$3 AND expires_at>clock_timestamp() RETURNING id`,
          [projectId,user.id,digest]);
        if (!consumed.rows.length) return false;
        await tx.query("DELETE FROM _msb_auth_tokens WHERE user_id=$1 AND token_type='password_reset'",[user.id]);
        await tx.query("UPDATE _msb_users SET password_hash=$1,active_session_id='',updated_at=NOW() WHERE id=$2",
          [hashPassword(newPassword),user.id]);
        await tx.query('UPDATE _msb_auth_sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL',[user.id]);
        return true;
      });
      if (!reset) return reply.code(400).send({error:'Invalid or expired reset token'});
      return reply.send({ reset: true });
    }
  );

  // Google OAuth 2.0: Redirect + Callback + Direct ID Token Sign-In
  app.get('/v1/auth/google', async (request, reply) => {
    const query = (request.query ?? {}) as { apiKey?: string; redirectTo?: string };
    const project=(await db.query<{id:string}>('SELECT id FROM _msb_projects WHERE anon_key=$1',[query.apiKey ?? ''])).rows[0];
    if (!project) return reply.code(401).send({error:'Project anonymous key required'});
    const settings=await enforceAuthProviderEnabled(db,project.id,'google',reply);
    if (!settings) return;
    if (query.redirectTo && !allowedDestination(settings,query.redirectTo))
      return reply.code(400).send({error:'Register the exact HTTPS redirect URL first'});
    const sRes = await db.query<{ google_client_id: string }>(
      `SELECT google_client_id FROM _msb_site_settings WHERE id = 1`
    );
    const clientId = process.env.GOOGLE_CLIENT_ID || sRes.rows[0]?.google_client_id || '';
    if (!clientId) {
      return reply.code(503).send({ error: 'Google OAuth Client ID is not configured', code: 'configuration_required' });
    }
    const callbackUrl = `${getCanonicalApiUrl(request)}/v1/auth/google/callback`;
    const state=randomBytes(32).toString('base64url');
    const browser=randomBytes(32).toString('base64url');
    const digest=createHash('sha256').update(state+':'+browser).digest('hex');
    await db.query('DELETE FROM _msb_login_states WHERE expires_at<NOW()');
    await db.query('INSERT INTO _msb_login_states(digest,project_id,destination) VALUES ($1,$2,$3)',
      [digest,project.id,query.redirectTo || '']);
    reply.header('Set-Cookie','__Host-sw_login='+browser+'; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=300');

    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', clientId);
    url.searchParams.set('redirect_uri', callbackUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    return reply.redirect(url.toString());
  });

  app.get('/v1/auth/google/callback', async (request, reply) => {
    const { code = '', state = '' } = (request.query ?? {}) as { code?: string; state?: string };
    if (!code) {
      return reply.code(400).send({ error: 'Missing Google OAuth authorization code' });
    }

    const browser=request.headers.cookie?.match(/(?:^|; *)__Host-sw_login=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
    if (!browser || typeof state!=='string' || state.length!==43)
      return reply.code(400).send({error:'Invalid OAuth state'});
    const digest=createHash('sha256').update(state+':'+browser).digest('hex');
    const project=(await db.query<{id:string;destination:string}>(
      'DELETE FROM _msb_login_states WHERE digest=$1 AND expires_at>NOW() RETURNING project_id AS id,destination',[digest])).rows[0];
    if (!project) return reply.code(400).send({error:'Invalid or expired OAuth state'});
    reply.header('Set-Cookie','__Host-sw_login=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    const allowed = await enforceAuthProviderEnabled(db, project.id, 'google', reply);
    if (!allowed) return;
    if (project.destination && !allowedDestination(allowed,project.destination))
      return reply.code(400).send({error:'Redirect is no longer registered'});
    const sRes = await db.query<{ google_client_id: string; google_client_secret: string }>(
      `SELECT google_client_id, google_client_secret FROM _msb_site_settings WHERE id = 1`
    );
    const clientId = process.env.GOOGLE_CLIENT_ID || sRes.rows[0]?.google_client_id || '';
    const clientSecret =
      process.env.GOOGLE_CLIENT_SECRET || sRes.rows[0]?.google_client_secret || '';
    const callbackUrl = `${getCanonicalApiUrl(request)}/v1/auth/google/callback`;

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
    if (!tokenResp.ok) {
      return reply.code(401).send({ error: 'Failed to exchange Google OAuth code' });
    }
    const tokenJson = (await tokenResp.json()) as { id_token?: string };
    const infoResp = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(
        tokenJson.id_token ?? ''
      )}`
    );
    if (!infoResp.ok) {
      return reply.code(401).send({ error: 'Failed to verify Google ID token' });
    }
    const profile = (await infoResp.json()) as {
      email?: string;
      name?: string;
      picture?: string;
    };
    if (!profile.email || !verifiedGoogleIdentity(profile,clientId)) {
      return reply.code(401).send({error:'Google identity could not be confirmed'});
    }

    const email = profile.email.toLowerCase().trim();
    const existing = await db.query<UserRow>(
      `SELECT * FROM _msb_users WHERE project_id = $1 AND email = $2 LIMIT 1`,
      [project.id, email]
    );

    let user = existing.rows[0];
    if (!user) {
      const id = randomUUID();
      const inserted = await db.query<UserRow>(
        `INSERT INTO _msb_users (id, project_id, email, password_hash, role, metadata, provider, email_verified)
         VALUES ($1, $2, $3, $4, 'authenticated', $5::jsonb, 'google', TRUE)
         RETURNING *`,
        [
          id,
          project.id,
          email,
          hashPassword(randomBytes(24).toString('hex')),
          JSON.stringify({ provider: 'google', name: profile.name, avatar: profile.picture }),
        ]
      );
      user = inserted.rows[0];
    } else if (user.is_disabled) {
      return reply.code(403).send({ error: 'Account has been disabled' });
    }

    if (user.mfa_enabled) return reply.send({mfaRequired:true,factors:['totp','recovery_code'],
      mfaChallengeToken:signToken({sub:user.id,projectId:user.project_id,email:user.email,role:user.role,type:'mfa_challenge'},config.jwtSecret,'5m')});
    const tokens = await issueTokens(user, config.jwtSecret, db);
    if (project.destination) {
      const dest = new URL(project.destination);
      dest.hash = new URLSearchParams({accessToken:tokens.accessToken,refreshToken:tokens.refreshToken}).toString();
      return reply.redirect(dest.toString());
    }
    return reply.send({ user: sanitizeUser(user), ...tokens });
  });

  // Generic OAuth provider entrypoint enforcing per-project provider toggles for GitHub, Apple, Microsoft
  app.get('/v1/auth/oauth/:provider', async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const allowedProviders: AuthProviderKey[] = ['google', 'github', 'apple', 'microsoft'];
    if (!allowedProviders.includes(provider as AuthProviderKey)) {
      return reply.code(400).send({ error: `Unsupported OAuth provider "${provider}"` });
    }
    const query = (request.query ?? {}) as { apiKey?: string; redirectTo?: string };
    if (!query.apiKey) {
      return reply.code(401).send({ error: 'apiKey query parameter is required' });
    }
    const projRes = await db.query<{ id: string }>(
      `SELECT id FROM _msb_projects WHERE anon_key = $1 LIMIT 1`,
      [query.apiKey]
    );
    if (!projRes.rows[0]) {
      return reply.code(401).send({ error: 'Invalid project API key' });
    }
    const allowed = await enforceAuthProviderEnabled(db, projRes.rows[0].id, provider as AuthProviderKey, reply);
    if (!allowed) return;

    if (provider === 'google') {
      const target = `${getCanonicalApiUrl(request)}/v1/auth/google?apiKey=${encodeURIComponent(query.apiKey)}&redirectTo=${encodeURIComponent(query.redirectTo ?? '')}`;
      return reply.redirect(target);
    }

    const envMap: Record<string, { id?: string; authUrl: string; scope: string }> = {
      github: {
        id: process.env.GITHUB_CLIENT_ID,
        authUrl: 'https://github.com/login/oauth/authorize',
        scope: 'read:user user:email',
      },
      apple: {
        id: process.env.APPLE_CLIENT_ID,
        authUrl: 'https://appleid.apple.com/auth/authorize',
        scope: 'name email',
      },
      microsoft: {
        id: process.env.MICROSOFT_CLIENT_ID,
        authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        scope: 'openid email profile',
      },
    };
    const cfg = envMap[provider];
    if (!cfg?.id) {
      return reply.code(503).send({
        error: `OAuth provider "${provider}" credentials are not configured on this server`,
        code: 'configuration_required',
        provider,
      });
    }
    const callbackUrl = `${getCanonicalApiUrl(request)}/v1/auth/oauth/${provider}/callback`;
    const state = Buffer.from(JSON.stringify({ apiKey: query.apiKey, redirectTo: query.redirectTo ?? '' })).toString('base64url');
    const url = new URL(cfg.authUrl);
    url.searchParams.set('client_id', cfg.id);
    url.searchParams.set('redirect_uri', callbackUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', cfg.scope);
    url.searchParams.set('state', state);
    return reply.redirect(url.toString());
  });

  app.post(
    '/v1/auth/google/token',
    { preHandler: middleware.requireProjectKey },
    async (request, reply) => {
      const allowed = await enforceAuthProviderEnabled(db, request.project!.id, 'google', reply);
      if (!allowed) return;
      const { idToken } = (request.body ?? {}) as { idToken?: string };
      if (!idToken) {
        return reply.code(400).send({ error: 'idToken is required' });
      }
      const infoResp = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
      );
      if (!infoResp.ok) {
        return reply.code(401).send({ error: 'Invalid Google ID token' });
      }
      const profile = (await infoResp.json()) as {
        email?: string;
        name?: string;
        picture?: string;
      };
      const clientId=process.env.GOOGLE_CLIENT_ID || (await db.query<{google_client_id:string}>(
        'SELECT google_client_id FROM _msb_site_settings WHERE id=1')).rows[0]?.google_client_id || '';
      if (!profile.email || !verifiedGoogleIdentity(profile,clientId)) {
        return reply.code(401).send({error:'Google identity could not be confirmed'});
      }
      const email = profile.email.toLowerCase().trim();
      const existing = await db.query<UserRow>(
        `SELECT * FROM _msb_users WHERE project_id = $1 AND email = $2 LIMIT 1`,
        [request.project!.id, email]
      );
      let user = existing.rows[0];
      if (!user) {
        const inserted = await db.query<UserRow>(
          `INSERT INTO _msb_users (id, project_id, email, password_hash, role, metadata, provider, email_verified)
           VALUES ($1, $2, $3, $4, 'authenticated', $5::jsonb, 'google', TRUE)
           RETURNING *`,
          [
            randomUUID(),
            request.project!.id,
            email,
            hashPassword(randomBytes(24).toString('hex')),
            JSON.stringify({ provider: 'google', name: profile.name, avatar: profile.picture }),
          ]
        );
        user = inserted.rows[0];
      } else if (user.is_disabled) {
        return reply.code(403).send({ error: 'Account has been disabled' });
      }
      if (user.mfa_enabled) return reply.send({mfaRequired:true,factors:['totp','recovery_code'],
      mfaChallengeToken:signToken({sub:user.id,projectId:user.project_id,email:user.email,role:user.role,type:'mfa_challenge'},config.jwtSecret,'5m')});
    const tokens = await issueTokens(user, config.jwtSecret, db);
      return reply.send({ user: sanitizeUser(user), ...tokens });
    }
  );

  app.patch(
    '/v1/auth/users/:id',
    { preHandler: middleware.requireServiceKey },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = z.object({ role: z.string().min(2).max(40) }).safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Role must be 2–40 characters' });
      }
      const res = await db.query<UserRow>(
        `UPDATE _msb_users SET role = $1, updated_at = NOW()
         WHERE id = $2 AND project_id = $3
         RETURNING *`,
        [parsed.data.role.trim(), id, request.project!.id]
      );
      if (!res.rows[0]) {
        return reply.code(404).send({ error: 'User not found' });
      }
      return reply.send({ user: sanitizeUser(res.rows[0]) });
    }
  );

  app.delete(
    '/v1/auth/users/:id',
    { preHandler: middleware.requireServiceKey },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const res = await db.query<{ id: string }>(
        `DELETE FROM _msb_users WHERE id = $1 AND project_id = $2 RETURNING id`,
        [id, request.project!.id]
      );
      if (!res.rows[0]) {
        return reply.code(404).send({ error: 'User not found' });
      }
      return reply.send({ deleted: id });
    }
  );
}

