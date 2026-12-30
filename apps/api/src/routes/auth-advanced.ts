import { consumeRecovery, allowedDestination } from '../utils/login-security.js';
import { phoneReady, phoneAllowed, readTwilioStatus } from '../utils/messaging.js';
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { hashPassword, signToken, verifyPassword, verifyToken } from '../utils/crypto.js';
import {
  DEFAULT_AUTH_SETTINGS,
  enforceAuthProviderEnabled,
  getProjectAuthSettings as loadProjectAuthSettings,
  type AuthSettingsRow,
} from '../utils/auth-providers.js';
import {
  sendEmailMessage,
  sendSmsMessage,
} from '../utils/messaging.js';
import {
  buildTotpUri,
  generateRecoveryCodes,
  generateTotpSecret,
  verifyTotpCode,
} from '../utils/totp.js';

const DEFAULT_SETTINGS = DEFAULT_AUTH_SETTINGS;

const otpRequestSchema = z.object({
  email: z.string().email().optional(),
  phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/).optional(),
  purpose: z
    .enum(['login', 'signup', 'verify_email', 'verify_phone', 'reset', 'change_email', 'change_phone'])
    .optional()
    .default('login'),
});

const otpVerifySchema = z.object({
  email: z.string().email().optional(),
  phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/).optional(),
  code: z.string().regex(/^\d{4,8}$/),
  purpose: z
    .enum(['login', 'signup', 'verify_email', 'verify_phone', 'reset', 'change_email', 'change_phone'])
    .optional()
    .default('login'),
});

const settingsUpdateSchema = z.object({
  otpLength: z.number().int().min(4).max(8).optional(),
  otpExpirySeconds: z.number().int().min(60).max(1800).optional(),
  otpResendCooldownSeconds: z.number().int().min(15).max(600).optional(),
  otpMaxAttempts: z.number().int().min(3).max(10).optional(),
  otpDailyLimit: z.number().int().min(10).max(100000).optional(),
  emailProvider: z.enum(['resend', 'sendgrid', 'mailgun', 'ses', 'smtp']).optional(),
  smsProvider: z.enum(['twilio', 'msg91', 'whatsapp', 'sns']).optional(),
  dltSenderId: z.string().max(20).optional(),
  dltTemplateId: z.string().max(80).optional(),
  emailTemplateSubject: z.string().max(150).optional(),
  emailTemplateBody: z.string().max(2000).optional(),
  smsTemplateBody: z.string().max(500).optional(),
  siteUrl: z.string().max(300).optional(),
  redirectUrls: z.array(z.string().max(300)).max(25).optional(),
  providersEnabled: z.record(z.boolean()).optional(),
});

function formatSettings(row: AuthSettingsRow) {
  return {
    otpLength: row.otp_length,
    otpExpirySeconds: row.otp_expiry_seconds,
    otpResendCooldownSeconds: row.otp_resend_cooldown_seconds,
    otpMaxAttempts: row.otp_max_attempts,
    otpDailyLimit: row.otp_daily_limit,
    emailProvider: row.email_provider,
    smsProvider: row.sms_provider,
    dltSenderId: row.dlt_sender_id,
    dltTemplateId: row.dlt_template_id,
    emailTemplateSubject: row.email_template_subject,
    emailTemplateBody: row.email_template_body,
    smsTemplateBody: row.sms_template_body,
    siteUrl: row.site_url,
    redirectUrls: Array.isArray(row.redirect_urls) ? row.redirect_urls : [],
    providersEnabled: row.providers_enabled ?? DEFAULT_SETTINGS.providers_enabled,
    providerHealth: {
      emailConfigured: Boolean(row.email_provider === 'resend' ? process.env.RESEND_API_KEY : row.email_provider === 'sendgrid' && process.env.SENDGRID_API_KEY),
      smsConfigured: phoneAllowed(row.project_id) && phoneReady(row.sms_provider, row.dlt_sender_id, row.dlt_template_id),
    },
  };
}

function hashOtpCode(
  jwtSecret: string,
  projectId: string,
  recipient: string,
  purpose: string,
  code: string
): string {
  return createHmac('sha256', jwtSecret)
    .update(`${projectId}:${recipient}:${purpose}:${code}`)
    .digest('hex');
}

function generateNumericOtp(length = 6): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String(randomInt(0, 10));
  }
  return out;
}

export async function recordAuthLog(
  db: DbClient,
  opts: {
    projectId: string;
    userId?: string | null;
    eventType: string;
    recipient?: string;
    ipAddress?: string;
    status?: string;
    detail?: string;
  }
) {
  await db
    .query(
      `INSERT INTO _msb_auth_logs (id, project_id, user_id, event_type, recipient, ip_address, status, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        randomUUID(),
        opts.projectId,
        opts.userId ?? null,
        opts.eventType,
        (opts.recipient ?? '').slice(0, 180),
        (opts.ipAddress ?? '').slice(0, 80),
        (opts.status ?? 'ok').slice(0, 40),
        (opts.detail ?? '').slice(0, 240),
      ]
    )
    .catch(() => {});
}

export function registerAuthAdvancedRoutes(
  app: FastifyInstance,
  db: DbClient,
  config: AppConfig,
  middleware: {
    requireProjectKey: (req: any, rep: any) => Promise<unknown>;
    requireServiceKey: (req: any, rep: any) => Promise<unknown>;
    requireUserJwt: (req: any, rep: any) => Promise<unknown>;
  }
) {
  async function getProjectAuthSettings(projectId: string): Promise<AuthSettingsRow> {
    return loadProjectAuthSettings(db, projectId);
  }

  async function issueTrackedSession(user: {
    id: string;
    project_id: string;
    email: string;
    role: string;
  }, ip: string, ua: string) {
    const sid = randomUUID();
    await db.query(`UPDATE _msb_users SET active_session_id = $1, last_login_at = NOW() WHERE id = $2`, [
      sid,
      user.id,
    ]);
    const accessToken = signToken(
      { sub: user.id, projectId: user.project_id, email: user.email, role: user.role, sid, type: 'access' },
      config.jwtSecret,
      '1h'
    );
    const refreshToken = signToken(
      { sub: user.id, projectId: user.project_id, email: user.email, role: user.role, sid, type: 'refresh' },
      config.jwtSecret,
      '30d'
    );
    const refreshHash = createHash('sha256').update(refreshToken).digest('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    await db.query(
      `INSERT INTO _msb_auth_sessions (id, project_id, user_id, refresh_hash, user_agent, ip_address, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [sid, user.project_id, user.id, refreshHash, ua.slice(0, 200), ip.slice(0, 80), expiresAt]
    );
    return { accessToken, refreshToken, sessionId: sid };
  }

  // ---- Per-Project Auth & OTP Settings ----
  app.get('/v1/auth/settings', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const row = await getProjectAuthSettings(request.project!.id);
    return reply.send({ settings: formatSettings(row) });
  });

  app.put('/v1/auth/settings', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const parsed = settingsUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
    }
    const cur = await getProjectAuthSettings(request.project!.id);
    const d = parsed.data;
    const res = await db.query<AuthSettingsRow>(
      `INSERT INTO _msb_auth_settings (
         project_id, otp_length, otp_expiry_seconds, otp_resend_cooldown_seconds,
         otp_max_attempts, otp_daily_limit, email_provider, sms_provider,
         dlt_sender_id, dlt_template_id, email_template_subject, email_template_body,
         sms_template_body, site_url, redirect_urls, providers_enabled, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,NOW())
       ON CONFLICT (project_id) DO UPDATE SET
         otp_length = EXCLUDED.otp_length,
         otp_expiry_seconds = EXCLUDED.otp_expiry_seconds,
         otp_resend_cooldown_seconds = EXCLUDED.otp_resend_cooldown_seconds,
         otp_max_attempts = EXCLUDED.otp_max_attempts,
         otp_daily_limit = EXCLUDED.otp_daily_limit,
         email_provider = EXCLUDED.email_provider,
         sms_provider = EXCLUDED.sms_provider,
         dlt_sender_id = EXCLUDED.dlt_sender_id,
         dlt_template_id = EXCLUDED.dlt_template_id,
         email_template_subject = EXCLUDED.email_template_subject,
         email_template_body = EXCLUDED.email_template_body,
         sms_template_body = EXCLUDED.sms_template_body,
         site_url = EXCLUDED.site_url,
         redirect_urls = EXCLUDED.redirect_urls,
         providers_enabled = EXCLUDED.providers_enabled,
         updated_at = NOW()
       RETURNING *`,
      [
        request.project!.id,
        d.otpLength ?? cur.otp_length,
        d.otpExpirySeconds ?? cur.otp_expiry_seconds,
        d.otpResendCooldownSeconds ?? cur.otp_resend_cooldown_seconds,
        d.otpMaxAttempts ?? cur.otp_max_attempts,
        d.otpDailyLimit ?? cur.otp_daily_limit,
        d.emailProvider ?? cur.email_provider,
        d.smsProvider ?? cur.sms_provider,
        d.dltSenderId ?? cur.dlt_sender_id,
        d.dltTemplateId ?? cur.dlt_template_id,
        d.emailTemplateSubject ?? cur.email_template_subject,
        d.emailTemplateBody ?? cur.email_template_body,
        d.smsTemplateBody ?? cur.sms_template_body,
        d.siteUrl ?? cur.site_url,
        JSON.stringify(d.redirectUrls ?? cur.redirect_urls),
        JSON.stringify(d.providersEnabled ?? cur.providers_enabled),
      ]
    );
    await recordAuthLog(db, {
      projectId: request.project!.id,
      eventType: 'settings_updated',
      ipAddress: request.ip,
      detail: 'Updated project auth & OTP settings',
    });
    return reply.send({ settings: formatSettings(res.rows[0]) });
  });

  // ---- OTP Request / Resend / Verify ----
  async function handleOtpIssue(request: any, reply: any) {
    const parsed = otpRequestSchema.safeParse(request.body);
    if (!parsed.success || (Boolean(parsed.data.email) === Boolean(parsed.data.phone))) {
      return reply.code(400).send({ error: 'Provide either a valid email or phone number' });
    }

    const projectId = request.project!.id;
    const channel: 'email' | 'sms' = parsed.data.phone ? 'sms' : 'email';
    const recipient = (parsed.data.phone ?? parsed.data.email ?? '').toLowerCase().trim();
    const purpose = parsed.data.purpose;
    const providerKey = channel === 'sms' ? 'sms_otp' : 'email_otp';
    const settings = await enforceAuthProviderEnabled(db, projectId, providerKey, reply, async () => {
      await recordAuthLog(db, {
        projectId,
        eventType: `otp_request_${channel}_blocked`,
        recipient,
        ipAddress: request.ip,
        status: 'provider_disabled',
        detail: `provider=${providerKey}`,
      });
    });
    if (!settings) return;

    if (channel === 'sms' && !phoneAllowed(projectId)) {
      return reply.code(503).send({error:'Phone delivery is not provisioned for this project'});
    }
    const code = generateNumericOtp(settings.otp_length);
    const codeHash = hashOtpCode(config.jwtSecret, projectId, recipient, purpose, code);
    const expiresAt = new Date(Date.now() + settings.otp_expiry_seconds * 1000).toISOString();
    const minutes = Math.max(1, Math.round(settings.otp_expiry_seconds / 60));

    // Serialize quota reservations only. Provider I/O runs outside the transaction.
    const challengeId = randomUUID();
    const wait = await db.transaction(async tx => {
      await tx.query('SELECT id FROM _msb_projects WHERE id=$1 FOR UPDATE',[projectId]);
      const recent = await tx.query<{uses:number;age:number|null}>(`
        SELECT count(*)::int AS uses,
          EXTRACT(epoch FROM clock_timestamp()-max(created_at) FILTER (WHERE recipient=$2 AND purpose=$3))::int AS age
        FROM _msb_otp_challenges WHERE project_id=$1 AND created_at>NOW()-interval '24 hours'`,
        [projectId,recipient,purpose]);
      const {uses,age} = recent.rows[0];
      if (uses >= settings.otp_daily_limit) return -1;
      if (age !== null && age < settings.otp_resend_cooldown_seconds) return settings.otp_resend_cooldown_seconds-age;
  
      await tx.query(
        `INSERT INTO _msb_otp_challenges
          (id, project_id, recipient, channel, purpose, code_hash, attempts, max_attempts, delivery_status, request_ip, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10)`,
        [
          challengeId,
          projectId,
          recipient,
          channel,
          purpose,
          codeHash,
          settings.otp_max_attempts,
          'pending',
          request.ip ?? '',
          expiresAt,
        ]
      );
  
      return 0;
    });
    if (wait < 0) return reply.code(429).send({error:'Daily OTP limit reached for this project'});
    if (wait) return reply.header('Retry-After',String(wait)).code(429).send({
      error: 'Please wait before requesting another code', retryAfterSeconds: wait
    });
    let delivery;
    if (channel === 'email') {
      const bodyText = settings.email_template_body
        .replace(/\{\{code\}\}/g, code)
        .replace(/\{\{minutes\}\}/g, String(minutes));
      delivery = await sendEmailMessage(
        {
          provider: settings.email_provider,
          to: recipient,
          subject: settings.email_template_subject,
          text: bodyText,
        },
        config.resendApiKey
      );
    } else {
      const bodyText = settings.sms_template_body
        .replace(/\{\{code\}\}/g, code)
        .replace(/\{\{minutes\}\}/g, String(minutes));
      delivery = await sendSmsMessage({
        provider: settings.sms_provider,
        to: recipient,
        text: bodyText, code,
        dltSenderId: settings.dlt_sender_id,
        dltTemplateId: settings.dlt_template_id,
      });
    }

    // Never invalidate a usable code on provider failure.
    await db.transaction(async tx => {
      await tx.query('UPDATE _msb_otp_challenges SET delivery_status=$2,transport=$3,provider_ref=$4 WHERE id=$1',
        [challengeId,delivery.status,delivery.provider,delivery.reference ?? null]);
      if (delivery.delivered) await tx.query(
        `UPDATE _msb_otp_challenges SET superseded_at=NOW()
         WHERE project_id=$1 AND recipient=$2 AND purpose=$3 AND id<>$4
         AND consumed_at IS NULL AND superseded_at IS NULL AND created_at <=
         (SELECT created_at FROM _msb_otp_challenges WHERE id=$4)`,[projectId,recipient,purpose,challengeId]);
    });

    await recordAuthLog(db, {
      projectId,
      eventType: `otp_request_${channel}`,
      recipient,
      ipAddress: request.ip,
      status: delivery.status,
      detail: `purpose=${purpose}`,
    });

    const isProd = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
    return reply.code(delivery.status === 'configuration_required' ? 503 : delivery.delivered ? 200 : 502).send({
      ...(delivery.delivered ? {challengeId} : {error:delivery.message}),
      channel,
      transport: delivery.provider,
      purpose,
      expiresInSeconds: settings.otp_expiry_seconds,
      resendCooldownSeconds: settings.otp_resend_cooldown_seconds,
      deliveryStatus: delivery.status,
      message: delivery.message,
      // Never leak plaintext OTP in production responses
      ...(!isProd && delivery.status === 'dev_inbox' ? { devInboxOnly: true } : {}),
    });
  }

  app.post('/v1/auth/otp/request', { preHandler: middleware.requireProjectKey }, handleOtpIssue);
  app.post('/v1/auth/otp/resend', { preHandler: middleware.requireProjectKey }, handleOtpIssue);

  app.post('/v1/auth/otp/verify', { preHandler: middleware.requireProjectKey }, async (request, reply) => {
    const parsed = otpVerifySchema.safeParse(request.body);
    if (!parsed.success || (Boolean(parsed.data.email) === Boolean(parsed.data.phone))) {
      return reply.code(400).send({ error: 'Recipient and numeric verification code are required' });
    }

    const projectId = request.project!.id;
    const channel: 'email' | 'sms' = parsed.data.phone ? 'sms' : 'email';
    const recipient = (parsed.data.phone ?? parsed.data.email ?? '').toLowerCase().trim();
    const purpose = parsed.data.purpose;
    const providerKey = channel === 'sms' ? 'sms_otp' : 'email_otp';
    const allowed = await enforceAuthProviderEnabled(db, projectId, providerKey, reply);
    if (!allowed) return;

    const challengeRes = await db.query<{
      id: string;
      code_hash: string;
      attempts: number;
      max_attempts: number;
      expires_at: string;
      consumed_at: string | null;
      superseded_at: string | null;
    }>(
      `SELECT id, code_hash, attempts, max_attempts, expires_at, consumed_at, superseded_at
       FROM _msb_otp_challenges
       WHERE project_id = $1 AND recipient = $2 AND purpose = $3
         AND consumed_at IS NULL AND superseded_at IS NULL
         AND delivery_status IN ('sent','dev_inbox')
       ORDER BY created_at DESC LIMIT 1`,
      [projectId, recipient, purpose]
    );
    const ch = challengeRes.rows[0];
    if (!ch) {
      return reply.code(400).send({ error: 'No active verification challenge found' });
    }
    if (new Date(ch.expires_at).getTime() <= Date.now()) {
      await recordAuthLog(db, { projectId, eventType: 'otp_verify', recipient, ipAddress: request.ip, status: 'expired' });
      return reply.code(400).send({ error: 'Verification code has expired' });
    }
    if (ch.attempts >= ch.max_attempts) {
      await recordAuthLog(db, { projectId, eventType: 'otp_verify', recipient, ipAddress: request.ip, status: 'locked' });
      return reply.code(429).send({ error: 'Too many invalid attempts. Request a new code.' });
    }

    const expectedHash = hashOtpCode(config.jwtSecret, projectId, recipient, purpose, parsed.data.code);
    const match =
      expectedHash.length === ch.code_hash.length &&
      timingSafeEqual(Buffer.from(expectedHash, 'hex'), Buffer.from(ch.code_hash, 'hex'));

    if (!match) {
      await db.query(`UPDATE _msb_otp_challenges SET attempts = attempts + 1 WHERE id = $1`, [ch.id]);
      await recordAuthLog(db, { projectId, eventType: 'otp_verify', recipient, ipAddress: request.ip, status: 'invalid' });
      return reply.code(401).send({ error: 'Invalid verification code' });
    }

    // Atomic single-use consumption
    const consumed = await db.query(
      `UPDATE _msb_otp_challenges
       SET consumed_at = NOW(), attempts = attempts + 1
       WHERE id = $1 AND consumed_at IS NULL AND superseded_at IS NULL
       AND attempts < max_attempts AND expires_at > NOW() RETURNING id`,
      [ch.id]
    );
    if (!consumed.rows[0]) {
      return reply.code(409).send({ error: 'Verification code already used' });
    }

    // Look up or create project user
    const userRes = await db.query<any>(
      channel === 'email'
        ? `SELECT * FROM _msb_users WHERE project_id = $1 AND email = $2 LIMIT 1`
        : `SELECT * FROM _msb_users WHERE project_id = $1 AND phone = $2 LIMIT 1`,
      [projectId, recipient]
    );
    let user = userRes.rows[0];
    if (!user) {
      const pseudoEmail = channel === 'email' ? recipient : `${recipient.replace(/[^0-9]/g, '')}@phone.local`;
      const created = await db.query<any>(
        `INSERT INTO _msb_users (id, project_id, email, phone, password_hash, role, provider, email_verified, phone_verified)
         VALUES ($1, $2, $3, $4, $5, 'authenticated', $6, $7, $8)
         RETURNING *`,
        [
          randomUUID(),
          projectId,
          pseudoEmail,
          channel === 'sms' ? recipient : '',
          hashPassword(randomBytes(24).toString('hex')),
          channel === 'email' ? 'email_otp' : 'sms_otp',
          channel === 'email',
          channel === 'sms',
        ]
      );
      user = created.rows[0];
    } else {
      if (user.is_disabled) {
        return reply.code(403).send({ error: 'Account has been disabled' });
      }
      const updated = await db.query<any>(
        channel === 'email'
          ? `UPDATE _msb_users SET email_verified = TRUE, updated_at = NOW() WHERE id = $1 RETURNING *`
          : `UPDATE _msb_users SET phone_verified = TRUE, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [user.id]
      );
      user = updated.rows[0];
    }

    if (user.mfa_enabled) {
      const mfaChallengeToken = signToken({
        sub:user.id, projectId:user.project_id, email:user.email, role:user.role, type:'mfa_challenge'
      }, config.jwtSecret, '5m');
      return reply.send({mfaRequired:true, mfaChallengeToken, factors:['totp','recovery_code']});
    }
    const tokens = await issueTrackedSession(
      user,
      request.ip ?? '',
      String(request.headers['user-agent'] ?? '')
    );
    await recordAuthLog(db, {
      projectId,
      userId: user.id,
      eventType: `otp_verified_${channel}`,
      recipient,
      ipAddress: request.ip,
      status: 'ok',
    });

    return reply.send({
      verified: true,
      user: {
        id: user.id,
        projectId: user.project_id,
        email: user.email,
        phone: user.phone ?? '',
        role: user.role,
        emailVerified: Boolean(user.email_verified),
        phoneVerified: Boolean(user.phone_verified),
        mfaEnabled: Boolean(user.mfa_enabled),
        provider: user.provider ?? 'email',
      },
      ...tokens,
    });
  });

  // ---- Sessions & Logout ----
  app.post('/v1/auth/logout', { preHandler: middleware.requireUserJwt }, async (request, reply) => {
    const authHeader = String(request.headers.authorization ?? '');
    if (authHeader.startsWith('Bearer ')) {
      await db.query(
        `UPDATE _msb_auth_sessions SET revoked_at = NOW()
         WHERE project_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
        [request.project!.id, request.authUser!.id]
      );
      await db.query(`UPDATE _msb_users SET active_session_id = '' WHERE id = $1`, [request.authUser!.id]);
    }
    await recordAuthLog(db, {
      projectId: request.project!.id,
      userId: request.authUser!.id,
      eventType: 'logout',
      ipAddress: request.ip,
    });
    return reply.send({ signedOut: true });
  });

  app.get('/v1/auth/sessions', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const res = await db.query(
      `SELECT s.id, s.user_id, u.email, s.user_agent, s.ip_address, s.expires_at, s.revoked_at, s.last_seen_at, s.created_at
       FROM _msb_auth_sessions s
       LEFT JOIN _msb_users u ON u.id = s.user_id
       WHERE s.project_id = $1
       ORDER BY s.created_at DESC
       LIMIT 100`,
      [request.project!.id]
    );
    return reply.send({ sessions: res.rows });
  });

  app.delete('/v1/auth/sessions/:id', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const { id } = request.params as { id: string };
    await db.query(
      `UPDATE _msb_auth_sessions SET revoked_at = NOW() WHERE id = $1 AND project_id = $2`,
      [id, request.project!.id]
    );
    await recordAuthLog(db, {
      projectId: request.project!.id,
      eventType: 'session_revoked',
      ipAddress: request.ip,
      detail: `session=${id}`,
    });
    return reply.send({ revoked: id });
  });

  app.post('/v1/auth/sessions/revoke-all', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const { userId } = (request.body ?? {}) as { userId?: string };
    if (!userId) return reply.code(400).send({ error: 'userId is required' });
    await db.query(
      `UPDATE _msb_auth_sessions SET revoked_at = NOW() WHERE project_id = $1 AND user_id = $2`,
      [request.project!.id, userId]
    );
    await db.query(`UPDATE _msb_users SET active_session_id = '' WHERE id = $1 AND project_id = $2`, [
      userId,
      request.project!.id,
    ]);
    await recordAuthLog(db, {
      projectId: request.project!.id,
      userId,
      eventType: 'sessions_revoked_all',
      ipAddress: request.ip,
    });
    return reply.send({ revokedAll: true, userId });
  });

  // ---- Password Change, Disable User & Invite ----
  app.patch('/v1/auth/password', { preHandler: middleware.requireUserJwt }, async (request, reply) => {
    const parsed = z
      .object({ currentPassword: z.string().min(1), newPassword: z.string().min(6).max(128) })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'currentPassword and newPassword (min 6 chars) required' });
    }
    const res = await db.query<{ id: string; password_hash: string }>(
      `SELECT id, password_hash FROM _msb_users WHERE id = $1 AND project_id = $2 LIMIT 1`,
      [request.authUser!.id, request.project!.id]
    );
    if (!res.rows[0] || !verifyPassword(parsed.data.currentPassword, res.rows[0].password_hash)) {
      return reply.code(401).send({ error: 'Current password is incorrect' });
    }
    await db.query(`UPDATE _msb_users SET password_hash = $1, updated_at = NOW() WHERE id = $2`, [
      hashPassword(parsed.data.newPassword),
      request.authUser!.id,
    ]);
    await recordAuthLog(db, {
      projectId: request.project!.id,
      userId: request.authUser!.id,
      eventType: 'password_changed',
      ipAddress: request.ip,
    });
    return reply.send({ updated: true });
  });

  app.patch('/v1/auth/users/:id/status', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ isDisabled: z.boolean() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'isDisabled boolean required' });
    const res = await db.query(
      `UPDATE _msb_users SET is_disabled = $1, updated_at = NOW()
       WHERE id = $2 AND project_id = $3
       RETURNING id, email, role, is_disabled`,
      [parsed.data.isDisabled, id, request.project!.id]
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'User not found' });
    if (parsed.data.isDisabled) {
      await db.query(
        `UPDATE _msb_auth_sessions SET revoked_at = NOW() WHERE project_id = $1 AND user_id = $2`,
        [request.project!.id, id]
      );
      await db.query(`UPDATE _msb_users SET active_session_id = '' WHERE id = $1`, [id]);
    }
    await recordAuthLog(db, {
      projectId: request.project!.id,
      userId: id,
      eventType: parsed.data.isDisabled ? 'user_disabled' : 'user_enabled',
      ipAddress: request.ip,
    });
    return reply.send({ user: res.rows[0] });
  });

  app.post('/v1/auth/invite', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const parsed = z.object({ email: z.string().email(), role: z.string().min(2).max(40).default('authenticated') }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Valid email is required' });
    const email = parsed.data.email.toLowerCase().trim();
    const id = randomUUID();
    try {
      const created = await db.query(
        `INSERT INTO _msb_users (id, project_id, email, password_hash, role, provider)
         VALUES ($1, $2, $3, $4, $5, 'invite')
         RETURNING id, email, role, created_at`,
        [id, request.project!.id, email, hashPassword(randomBytes(24).toString('hex')), parsed.data.role]
      );
      const settings = await getProjectAuthSettings(request.project!.id);
      const delivery = await sendEmailMessage(
        {
          provider: settings.email_provider,
          to: email,
          subject: 'You are invited',
          text: `You have been invited to join an application powered by Stackwire. Visit ${settings.site_url || 'the app'} and sign in using Email OTP or password reset.`,
        },
        config.resendApiKey
      );
      await recordAuthLog(db, {
        projectId: request.project!.id,
        userId: id,
        eventType: 'user_invited',
        recipient: email,
        status: delivery.status,
      });
      return reply.code(201).send({ user: created.rows[0], deliveryStatus: delivery.status });
    } catch (err: any) {
      if (err?.code === '23505') return reply.code(409).send({ error: 'User already exists' });
      throw err;
    }
  });

  // ---- TOTP MFA ----
  app.post('/v1/auth/mfa/totp/enroll', { preHandler: middleware.requireUserJwt }, async (request, reply) => {
    const secret = generateTotpSecret();
    const recovery = generateRecoveryCodes(8);
    const enrollment=await db.query(
      `UPDATE _msb_users SET totp_secret = $1, recovery_codes_hash = $2::jsonb, mfa_enabled = FALSE, updated_at = NOW()
       WHERE id = $3 AND project_id = $4 AND NOT mfa_enabled RETURNING id`,
      [secret, JSON.stringify(recovery.hashed), request.authUser!.id, request.project!.id]
    );
    if (!enrollment.rows.length) return reply.code(409).send({error:'MFA already enabled'});
    return reply.send({
      secret,
      otpauthUri: buildTotpUri(secret, request.authUser!.email),
      recoveryCodes: recovery.plain,
    });
  });

  app.post('/v1/auth/mfa/totp/verify', { preHandler: middleware.requireUserJwt }, async (request, reply) => {
    const parsed = z.object({ code: z.string().min(6).max(10) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: '6-digit TOTP code required' });
    const res = await db.query<{ totp_secret: string }>(
      `SELECT totp_secret FROM _msb_users WHERE id = $1 AND project_id = $2 LIMIT 1`,
      [request.authUser!.id, request.project!.id]
    );
    const secret = res.rows[0]?.totp_secret;
    if (!secret || !verifyTotpCode(secret, parsed.data.code)) {
      return reply.code(401).send({ error: 'Invalid authenticator code' });
    }
    const enabled=await db.query(`UPDATE _msb_users SET mfa_enabled=TRUE,updated_at=NOW() WHERE id=$1 AND totp_secret=$2 RETURNING id`,
      [request.authUser!.id,secret]);
    if (!enabled.rows.length) return reply.code(409).send({error:'Enrollment changed'});
    await recordAuthLog(db, {
      projectId: request.project!.id,
      userId: request.authUser!.id,
      eventType: 'mfa_enabled',
      ipAddress: request.ip,
    });
    return reply.send({ mfaEnabled: true });
  });

  // ---- Complete MFA Login Challenge (TOTP or single-use recovery code) ----
  app.post('/v1/auth/mfa/challenge/verify', { preHandler: middleware.requireProjectKey }, async (request, reply) => {
    const parsed = z
      .object({ mfaChallengeToken: z.string().min(10), code: z.string().min(6).max(32) })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'mfaChallengeToken and code are required' });
    }
    let decoded: any;
    try {
      decoded = verifyToken(parsed.data.mfaChallengeToken, config.jwtSecret);
    } catch {
      return reply.code(401).send({ error: 'Invalid or expired MFA challenge token' });
    }
    if (decoded.type !== 'mfa_challenge' || decoded.projectId !== request.project!.id) {
      return reply.code(401).send({ error: 'Invalid MFA challenge token' });
    }
    const userRes = await db.query<any>(
      `SELECT * FROM _msb_users WHERE id = $1 AND project_id = $2 LIMIT 1`,
      [decoded.sub, request.project!.id]
    );
    const user = userRes.rows[0];
    if (!user || user.is_disabled) {
      return reply.code(403).send({ error: 'Account unavailable' });
    }
    let ok = false;
    if (user.totp_secret && verifyTotpCode(user.totp_secret, parsed.data.code)) {
      ok = true;
    } else if (Array.isArray(user.recovery_codes_hash)) {
      ok = await consumeRecovery(db,user.id,parsed.data.code);
    }
    if (!ok) {
      await recordAuthLog(db, { projectId: request.project!.id, userId: user.id, eventType: 'mfa_challenge_failed', ipAddress: request.ip, status: 'invalid' });
      return reply.code(401).send({ error: 'Invalid MFA code' });
    }
    const tokens = await issueTrackedSession(user, request.ip ?? '', String(request.headers['user-agent'] ?? ''));
    await recordAuthLog(db, { projectId: request.project!.id, userId: user.id, eventType: 'mfa_challenge_verified', ipAddress: request.ip, status: 'ok' });
    return reply.send({
      verified: true,
      user: {
        id: user.id,
        projectId: user.project_id,
        email: user.email,
        role: user.role,
        mfaEnabled: Boolean(user.mfa_enabled),
      },
      ...tokens,
    });
  });

  // ---- Anonymous Authentication ----
  app.post('/v1/auth/anonymous', { preHandler: middleware.requireProjectKey }, async (request, reply) => {
    const projectId = request.project!.id;
    const allowed = await enforceAuthProviderEnabled(db, projectId, 'anonymous', reply);
    if (!allowed) return;
    const id = randomUUID();
    const anonEmail = `anon-${id.slice(0, 12)}@anonymous.stackwire.local`;
    const res = await db.query<any>(
      `INSERT INTO _msb_users (id, project_id, email, password_hash, role, provider, metadata)
       VALUES ($1, $2, $3, $4, 'authenticated', 'anonymous', '{"anonymous":true}'::jsonb)
       RETURNING *`,
      [id, projectId, anonEmail, hashPassword(randomBytes(24).toString('hex'))]
    );
    const user = res.rows[0];
    const tokens = await issueTrackedSession(user, request.ip ?? '', String(request.headers['user-agent'] ?? ''));
    await recordAuthLog(db, { projectId, userId: user.id, eventType: 'anonymous_signin', ipAddress: request.ip });
    return reply.code(201).send({
      user: { id: user.id, projectId: user.project_id, email: user.email, role: user.role, isAnonymous: true },
      ...tokens,
    });
  });

  // ---- Magic Link Authentication ----
  app.post('/v1/auth/magic-link', { preHandler: middleware.requireProjectKey }, async (request, reply) => {
    const parsed = z.object({ email: z.string().email(), redirectTo: z.string().max(300).optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Valid email is required' });
    const projectId = request.project!.id;
    const settings = await enforceAuthProviderEnabled(db, projectId, 'magic_link', reply);
    if (!settings) return;

    const target=parsed.data.redirectTo || settings.site_url;
    if (target && !allowedDestination(settings,target))
      return reply.code(400).send({error:'Register the exact HTTPS redirect URL first'});
    const email = parsed.data.email.toLowerCase().trim();
    const rawToken = randomBytes(24).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + settings.otp_expiry_seconds * 1000).toISOString();

    await db.query(
      `INSERT INTO _msb_otp_challenges
        (id, project_id, recipient, channel, purpose, code_hash, attempts, max_attempts, delivery_status, request_ip, expires_at)
       VALUES ($1,$2,$3,'email','magic_link',$4,0,1,'sent',$5,$6)`,
      [randomUUID(), projectId, email, tokenHash, request.ip ?? '', expiresAt]
    );
    const destination=new URL(parsed.data.redirectTo || settings.site_url || 'https://stackwire-web.vercel.app');
    destination.searchParams.set('magic_token',rawToken);
    const delivery = await sendEmailMessage(
      {
        provider: settings.email_provider,
        to: email,
        subject: 'Your Magic Sign-In Link',
        text: `Sign in using this one-time link: ${destination.href}`,
      },
      config.resendApiKey
    );
    await recordAuthLog(db, { projectId, eventType: 'magic_link_requested', recipient: email, ipAddress: request.ip, status: delivery.status });
    return reply.code(delivery.status === 'configuration_required' ? 503 : delivery.delivered ? 200 : 502).send({
      sent: delivery.delivered,
      deliveryStatus: delivery.status,
      message: delivery.message,
    });
  });

  app.post('/v1/auth/magic-link/verify', { preHandler: middleware.requireProjectKey }, async (request, reply) => {
    const parsed = z.object({ email: z.string().email(), token: z.string().min(10) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'email and token are required' });
    const projectId = request.project!.id;
    const allowed = await enforceAuthProviderEnabled(db, projectId, 'magic_link', reply);
    if (!allowed) return;

    const email = parsed.data.email.toLowerCase().trim();
    const tokenHash = createHash('sha256').update(parsed.data.token).digest('hex');
    const consumed = await db.query<{ id: string }>( 
      `UPDATE _msb_otp_challenges
       SET consumed_at = NOW(), attempts = attempts + 1
       WHERE project_id = $1 AND recipient = $2 AND purpose = 'magic_link'
         AND code_hash = $3 AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at > NOW()
       RETURNING id`,
      [projectId, email, tokenHash]
    );
    if (!consumed.rows[0]) {
      return reply.code(401).send({ error: 'Invalid, used, or expired magic link token' });
    }
    let userRes = await db.query<any>(`SELECT * FROM _msb_users WHERE project_id = $1 AND email = $2 LIMIT 1`, [projectId, email]);
    let user = userRes.rows[0];
    if (!user) {
      const created = await db.query<any>(
        `INSERT INTO _msb_users (id, project_id, email, password_hash, role, provider, email_verified)
         VALUES ($1,$2,$3,$4,'authenticated','magic_link',TRUE) RETURNING *`,
        [randomUUID(), projectId, email, hashPassword(randomBytes(24).toString('hex'))]
      );
      user = created.rows[0];
    } else if (user.is_disabled) {
      return reply.code(403).send({ error: 'Account has been disabled' });
    }
    if (user.mfa_enabled) {
      const mfaChallengeToken = signToken({
        sub:user.id, projectId:user.project_id, email:user.email, role:user.role, type:'mfa_challenge'
      }, config.jwtSecret, '5m');
      return reply.send({mfaRequired:true, mfaChallengeToken, factors:['totp','recovery_code']});
    }
    const tokens = await issueTrackedSession(user, request.ip ?? '', String(request.headers['user-agent'] ?? ''));
    return reply.send({ verified: true, user: { id: user.id, email: user.email, role: user.role }, ...tokens });
  });

  // The service key scopes the lookup. Never return the destination, OTP or raw provider body.
  app.get('/v1/auth/otp/:id/delivery', {preHandler:middleware.requireServiceKey}, async (request,reply)=>{
    reply.header('Cache-Control','no-store');
    const id=z.string().uuid().safeParse((request.params as any).id);
    if (!id.success) return reply.code(400).send({error:'Invalid challenge ID'});
    const row=(await db.query<{transport:string;provider_ref:string;delivery_status:string}>(
      'SELECT transport,provider_ref,delivery_status FROM _msb_otp_challenges WHERE id=$1 AND project_id=$2',
      [id.data,request.project!.id])).rows[0];
    if (!row) return reply.code(404).send({error:'Challenge unavailable'});
    const status=row.provider_ref && ['twilio','whatsapp'].includes(row.transport)
      ? await readTwilioStatus(row.provider_ref) : null;
    return reply.send({provider:row.transport, providerReference:row.provider_ref,
      acceptance:row.delivery_status, carrierStatus:status ?? 'unknown'});
  });

  // ---- Provider Health & Test Delivery ----
  app.post('/v1/auth/providers/test', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const parsed = z
      .object({ channel: z.enum(['email', 'sms']), to: z.string().min(3) })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'channel (email|sms) and to are required' });
    const settings = await getProjectAuthSettings(request.project!.id);
    if (parsed.data.channel === 'sms' && !phoneAllowed(request.project!.id))
      return reply.code(503).send({error:'Phone delivery is not provisioned for this project'});
    const delivery = parsed.data.channel === 'email'
      ? await sendEmailMessage(
          { provider: settings.email_provider, to: parsed.data.to, subject: 'Stackwire Provider Test', text: 'Stackwire email provider test successful.' },
          config.resendApiKey
        )
      : await sendSmsMessage({
          provider: settings.sms_provider,
          to: parsed.data.to,
          text: 'Stackwire provider test 000000', code:'000000',
          dltSenderId: settings.dlt_sender_id,
          dltTemplateId: settings.dlt_template_id,
        });
    return reply.code(delivery.status === 'configuration_required' ? 503 : delivery.delivered ? 200 : 502).send({ delivery });
  });

  // ---- Auth Audit Logs ----
  app.get('/v1/auth/logs', { preHandler: middleware.requireServiceKey }, async (request, reply) => {
    const res = await db.query(
      `SELECT id, user_id, event_type, recipient, ip_address, status, detail, created_at
       FROM _msb_auth_logs
       WHERE project_id = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [request.project!.id]
    );
    return reply.send({ logs: res.rows });
  });
}

