import type { DbClient } from '../db/client.js';
import type { AuthSettingsRow } from './auth-providers.js';
import { createHash } from 'node:crypto';

export function allowedDestination(settings: AuthSettingsRow, raw: string) {
  try {
    const url=new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
    return [settings.site_url,...settings.redirect_urls].some(value=>{
      try { return new URL(value).href===url.href; } catch { return false; }
    });
  } catch { return false; }
}

export function verifiedGoogleIdentity(profile:any, clientId:string) {
  return Boolean(clientId && profile?.aud===clientId && profile.sub &&
    ['https://accounts.google.com','accounts.google.com'].includes(profile.iss) &&
    Number(profile.exp)>Date.now()/1000 && [true,'true'].includes(profile.email_verified) &&
    typeof profile.email==='string' && profile.email.includes('@'));
}

export async function consumeRecovery(db:DbClient, userId:string, code:string) {
  const hash=createHash('sha256').update(code.trim().toUpperCase()).digest('hex');
  const result=await db.query(
    `UPDATE _msb_users SET recovery_codes_hash=recovery_codes_hash - $2::text, updated_at=NOW()
     WHERE id=$1 AND mfa_enabled AND NOT is_disabled AND recovery_codes_hash ? $2::text RETURNING id`,
    [userId,hash]);
  return result.rows.length===1;
}
