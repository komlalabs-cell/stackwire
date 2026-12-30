import type { FastifyReply } from 'fastify';
import type { DbClient } from '../db/client.js';
import type { EmailProviderName, SmsProviderName } from './messaging.js';

export type AuthProviderKey =
  | 'email'
  | 'email_otp'
  | 'sms_otp'
  | 'magic_link'
  | 'google'
  | 'github'
  | 'apple'
  | 'microsoft'
  | 'anonymous';

export interface AuthSettingsRow {
  project_id: string;
  otp_length: number;
  otp_expiry_seconds: number;
  otp_resend_cooldown_seconds: number;
  otp_max_attempts: number;
  otp_daily_limit: number;
  email_provider: EmailProviderName;
  sms_provider: SmsProviderName;
  dlt_sender_id: string;
  dlt_template_id: string;
  email_template_subject: string;
  email_template_body: string;
  sms_template_body: string;
  site_url: string;
  redirect_urls: string[];
  providers_enabled: Record<string, boolean>;
}

export const DEFAULT_PROVIDERS_ENABLED: Record<AuthProviderKey, boolean> = {
  email: true,
  email_otp: true,
  sms_otp: false,
  magic_link: false,
  google: false,
  github: false,
  apple: false,
  microsoft: false,
  anonymous: false,
};

export const DEFAULT_AUTH_SETTINGS: Omit<AuthSettingsRow, 'project_id'> = {
  otp_length: 6,
  otp_expiry_seconds: 300,
  otp_resend_cooldown_seconds: 60,
  otp_max_attempts: 5,
  otp_daily_limit: 500,
  email_provider: 'resend',
  sms_provider: 'twilio',
  dlt_sender_id: '',
  dlt_template_id: '',
  email_template_subject: 'Your verification code',
  email_template_body: 'Your verification code is {{code}}. It expires in {{minutes}} minutes.',
  sms_template_body: 'Your verification code is {{code}}. Valid for {{minutes}} minutes.',
  site_url: '',
  redirect_urls: [],
  providers_enabled: { ...DEFAULT_PROVIDERS_ENABLED },
};

export async function getProjectAuthSettings(db: DbClient, projectId: string): Promise<AuthSettingsRow> {
  const res = await db.query<AuthSettingsRow>(
    `SELECT * FROM _msb_auth_settings WHERE project_id = $1 LIMIT 1`,
    [projectId]
  );
  if (!res.rows[0]) {
    return {
      project_id: projectId,
      ...DEFAULT_AUTH_SETTINGS,
      providers_enabled: { ...DEFAULT_PROVIDERS_ENABLED },
    };
  }
  const row = res.rows[0];
  return {
    ...row,
    providers_enabled: {
      ...DEFAULT_PROVIDERS_ENABLED,
      ...(row.providers_enabled ?? {}),
    },
  };
}

/**
 * Centralized server-side authentication provider enforcement.
 * Returns the loaded project auth settings if enabled, or sends HTTP 403 and returns null.
 */
export async function enforceAuthProviderEnabled(
  db: DbClient,
  projectId: string,
  provider: AuthProviderKey,
  reply: FastifyReply,
  onDenied?: (provider: AuthProviderKey) => Promise<void>
): Promise<AuthSettingsRow | null> {
  const settings = await getProjectAuthSettings(db, projectId);
  const enabled = settings.providers_enabled[provider] === true;
  if (!enabled) {
    if (onDenied) await onDenied(provider).catch(() => {});
    reply.code(403).send({
      error: `Authentication provider "${provider}" is disabled for this project`,
      code: 'provider_disabled',
      provider,
    });
    return null;
  }
  return settings;
}
