export type EmailProviderName = 'resend' | 'sendgrid' | 'mailgun' | 'ses' | 'smtp';
export type SmsProviderName = 'twilio' | 'msg91' | 'whatsapp' | 'sns';

export interface DeliveryResult {
  /** Gateway acceptance only. Device delivery requires a separate status check. */
  delivered: boolean;
  reference?: string;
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
  code?: string;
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
        method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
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
        method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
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

export function phoneReady(provider: SmsProviderName, sender?: string, template?: string) {
  const e = process.env;
  if (provider === 'msg91') return Boolean(e.MSG91_AUTH_KEY && (sender || e.MSG91_SENDER_ID) &&
    (template || e.MSG91_TEMPLATE_ID) && /^[A-Za-z][A-Za-z0-9_]{0,49}$/.test(e.MSG91_OTP_VARIABLE || 'OTP') &&
    (e.MSG91_OTP_VARIABLE || 'OTP').toLowerCase() !== 'mobiles');
  if (!e.TWILIO_ACCOUNT_SID || !e.TWILIO_AUTH_TOKEN) return false;
  if (provider === 'whatsapp') return Boolean(e.TWILIO_WHATSAPP_FROM && e.TWILIO_WHATSAPP_CONTENT_SID);
  return provider === 'twilio' && Boolean(e.TWILIO_FROM_NUMBER);
}

export function phoneAllowed(projectId: string) {
  return !isProductionRuntime() || (process.env.PHONE_OTP_PROJECT_IDS || '').split(',').some(id => id.trim() === projectId);
}

export async function sendSmsMessage(input: SmsDeliveryInput): Promise<DeliveryResult> {
  const provider = input.provider ?? 'twilio';

  if (!/^\+[1-9]\d{7,14}$/.test(input.to)) return {delivered:false, provider, status:'failed', message:'Use international format with country code'};
  if (provider === 'twilio' || provider === 'whatsapp') {
    const whatsapp = provider === 'whatsapp';
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    const from = whatsapp ? process.env.TWILIO_WHATSAPP_FROM : process.env.TWILIO_FROM_NUMBER;
    if (!sid || !token || !from || (whatsapp && (!input.code || !process.env.TWILIO_WHATSAPP_CONTENT_SID))) {
      if (!whatsapp && !isProductionRuntime()) {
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
      const form = whatsapp ? new URLSearchParams({
        To: 'whatsapp:' + input.to, From: 'whatsapp:' + from.replace(/^whatsapp:/, ''),
        ContentSid: process.env.TWILIO_WHATSAPP_CONTENT_SID!,
        ContentVariables: JSON.stringify({ '1': input.code })
      }) : new URLSearchParams({ To: input.to, From: from, Body: input.text });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      const result = await res.json() as any;
      return res.ok && result?.sid && !result.error_code && ['accepted','queued','sending','sent','delivered'].includes(result.status)
        ? { delivered: true, provider, status: 'sent', message: 'Accepted by Twilio', reference:result.sid }
        : { delivered: false, provider, status: 'failed', message: `Twilio HTTP ${res.status}` };
    } catch {
      return { delivered: false, provider, status: 'failed', message: 'Twilio network error' };
    }
  }

  if (provider === 'msg91') {
    const authKey = process.env.MSG91_AUTH_KEY;
    const sender = input.dltSenderId || process.env.MSG91_SENDER_ID;
    const templateId = input.dltTemplateId || process.env.MSG91_TEMPLATE_ID;
    if (!authKey || !sender || !templateId || !phoneReady(provider,sender,templateId) || !input.code) {
      return {
        delivered: false,
        provider,
        status: 'configuration_required',
        message: 'Provider configuration required',
      };
    }
    try {
      const res = await fetch('https://control.msg91.com/api/v5/flow/', {
        method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
        headers: { authkey: authKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          template_id: templateId,
          sender,
          short_url: '0',
          recipients: [{ mobiles: input.to.replace(/[^0-9]/g, ''), [process.env.MSG91_OTP_VARIABLE || 'OTP']: input.code }],
        }),
      });
      const result = await res.json() as any;
      return res.ok && result?.type === 'success' && !result.error
        ? { delivered: true, provider, status: 'sent', message: 'Accepted by MSG91',
            reference: typeof result.message==='string' && /^[a-zA-Z0-9_-]{12,100}$/.test(result.message) ? result.message : undefined }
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


export async function readTwilioStatus(reference: string) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token || !/^SM[a-f0-9]{32}$/i.test(reference)) return null;
  const url = 'https://api.twilio.com/2010-04-01/Accounts/'+encodeURIComponent(sid)+'/Messages/'+reference+'.json';
  try {
    const res = await fetch(url,{
      headers:{Authorization:'Basic '+Buffer.from(sid+':'+token).toString('base64')},
      redirect:'error', signal:AbortSignal.timeout(5000)
    });
    if (!res.ok) return null;
    const data = await res.json() as any;
    return data.sid===reference && ['queued','accepted','sending','sent','delivered','read','undelivered','failed','canceled'].includes(data.status)
      ? data.status as string : null;
  } catch { return null; }
}
