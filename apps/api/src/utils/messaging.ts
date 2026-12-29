export type EmailProviderName = 'resend' | 'sendgrid' | 'mailgun' | 'ses' | 'smtp';
export type SmsProviderName = 'twilio' | 'msg91' | 'sns';

export interface DeliveryResult {
  delivered: boolean;
  provider: string;
  status: 'sent' | 'configuration_required' | 'dev_inbox' | 'failed';
  message: string;
}

export interface EmailDeliveryInput {
  provider?: EmailProviderName;
  to: string;
  subject: string;
  text: string;
  from?: string;
}

export interface SmsDeliveryInput {
  provider?: SmsProviderName;
  to: string;
  text: string;
  dltSenderId?: string;
  dltTemplateId?: string;
}

const isProductionRuntime = () =>
  Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');

// In-memory local inbox ONLY for non-production development & automated tests
const devInbox: Array<{ channel: 'email' | 'sms'; to: string; subject?: string; text: string; createdAt: string }> = [];

export function getDevInbox() {
  if (isProductionRuntime()) return [];
  return [...devInbox];
}

export function clearDevInbox() {
  devInbox.length = 0;
}

export async function sendEmailMessage(
  input: EmailDeliveryInput,
  resendApiKeyOverride?: string
): Promise<DeliveryResult> {
  const provider = input.provider ?? 'resend';

  if (provider === 'resend') {
    const key = resendApiKeyOverride || process.env.RESEND_API_KEY;
    if (!key) {
      if (!isProductionRuntime()) {
        devInbox.push({
          channel: 'email',
          to: input.to,
          subject: input.subject,
          text: input.text,
          createdAt: new Date().toISOString(),
        });
        return { delivered: true, provider, status: 'dev_inbox', message: 'Captured in local dev inbox' };
      }
      return {
        delivered: false,
        provider,
        status: 'configuration_required',
        message: 'Provider configuration required',
      };
    }
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: input.from ?? (process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev'),
          to: input.to,
          subject: input.subject,
          text: input.text,
        }),
      });
      return res.ok
        ? { delivered: true, provider, status: 'sent', message: 'Email sent via Resend' }
        : { delivered: false, provider, status: 'failed', message: `Resend HTTP ${res.status}` };
    } catch {
      return { delivered: false, provider, status: 'failed', message: 'Resend network error' };
    }
  }

  if (provider === 'sendgrid') {
    const key = process.env.SENDGRID_API_KEY;
    if (!key) {
      return {
        delivered: false,
        provider,
        status: 'configuration_required',
        message: 'Provider configuration required',
      };
    }
    try {
      const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: input.to }] }],
          from: { email: input.from ?? (process.env.SENDGRID_FROM_EMAIL || 'no-reply@stackwire.cloud') },
          subject: input.subject,
          content: [{ type: 'text/plain', value: input.text }],
        }),
      });
      return res.ok
        ? { delivered: true, provider, status: 'sent', message: 'Email sent via SendGrid' }
        : { delivered: false, provider, status: 'failed', message: `SendGrid HTTP ${res.status}` };
    } catch {
      return { delivered: false, provider, status: 'failed', message: 'SendGrid network error' };
    }
  }

  // Mailgun / SES / SMTP require provider gateway credentials
  return {
    delivered: false,
    provider,
    status: 'configuration_required',
    message: 'Provider configuration required',
  };
}

export async function sendSmsMessage(input: SmsDeliveryInput): Promise<DeliveryResult> {
  const provider = input.provider ?? 'twilio';

  if (provider === 'twilio') {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = process.env.TWILIO_FROM_NUMBER;
    if (!sid || !token || !from) {
      if (!isProductionRuntime()) {
        devInbox.push({
          channel: 'sms',
          to: input.to,
          text: input.text,
          createdAt: new Date().toISOString(),
        });
        return { delivered: true, provider, status: 'dev_inbox', message: 'Captured in local dev inbox' };
      }
      return {
        delivered: false,
        provider,
        status: 'configuration_required',
        message: 'Provider configuration required',
      };
    }
    try {
      const auth = Buffer.from(`${sid}:${token}`).toString('base64');
      const form = new URLSearchParams({ To: input.to, From: from, Body: input.text });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      return res.ok
        ? { delivered: true, provider, status: 'sent', message: 'SMS sent via Twilio' }
        : { delivered: false, provider, status: 'failed', message: `Twilio HTTP ${res.status}` };
    } catch {
      return { delivered: false, provider, status: 'failed', message: 'Twilio network error' };
    }
  }

  if (provider === 'msg91') {
    const authKey = process.env.MSG91_AUTH_KEY;
    const sender = input.dltSenderId || process.env.MSG91_SENDER_ID;
    const templateId = input.dltTemplateId || process.env.MSG91_TEMPLATE_ID;
    if (!authKey || !sender || !templateId) {
      return {
        delivered: false,
        provider,
        status: 'configuration_required',
        message: 'Provider configuration required',
      };
    }
    try {
      const res = await fetch('https://control.msg91.com/api/v5/flow/', {
        method: 'POST',
        headers: { authkey: authKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          template_id: templateId,
          sender,
          short_url: '0',
          recipients: [{ mobiles: input.to.replace(/[^0-9]/g, ''), message: input.text }],
        }),
      });
      return res.ok
        ? { delivered: true, provider, status: 'sent', message: 'SMS sent via MSG91' }
        : { delivered: false, provider, status: 'failed', message: `MSG91 HTTP ${res.status}` };
    } catch {
      return { delivered: false, provider, status: 'failed', message: 'MSG91 network error' };
    }
  }

  return {
    delivered: false,
    provider,
    status: 'configuration_required',
    message: 'Provider configuration required',
  };
}
