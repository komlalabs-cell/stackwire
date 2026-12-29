# Stackwire — Deployment Guide

## Production Hosting
- **GitHub:** `https://github.com/komlalabs-cell/stackwire` (`main`)
- **Vercel Team:** `komlalabs-1740s-projects`
  - **API Project:** `stackwire-api` (Root Directory: `apps/api`) → `https://stackwire-api.vercel.app`
  - **Web Project:** `stackwire-web` (Root Directory: `apps/web`) → `https://stackwire-web.vercel.app`
- **Database:** Neon PostgreSQL (`neon-lime-cloud`, Free plan, region `sin1` Singapore)

## Required Environment Variables (Names Only)
### `stackwire-api`
- `DATABASE_URL` (auto-provided by Neon)
- `JWT_SECRET` (32+ char random secret; rotate before real production traffic)
- `ADMIN_SECRET` (32+ char random secret; distinct from `JWT_SECRET`)
- `CRON_SECRET` (secures `/v1/cron/daily-backups`)
- `RESEND_API_KEY`, `RESEND_FROM_EMAIL` (optional — activates real emails)
- `CORS_ALLOWED_ORIGINS` (recommended allowlist for final custom domain)
- `STACKWIRE_TRUSTED_EXECUTION` (`false` by default; `true` only on trusted operator instances)
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` (optional — Twilio SMS)
- `MSG91_AUTH_KEY`, `MSG91_SENDER_ID`, `MSG91_TEMPLATE_ID` (optional — India DLT SMS)
- `UNLIMITED_DEMO_EMAILS` (defaults to `avitsolutionstech@gmail.com`)

### `stackwire-web`
- `NEXT_PUBLIC_API_URL` (`https://stackwire-api.vercel.app`)

## Persistent WebSocket Hosting (Optional)
Use the included `Dockerfile` and `docker-compose.yml` on a VPS / Railway / Hostinger KVM VPS for long-lived WebSocket connections.

## Rollback
In Vercel → Deployments → select the previous Ready deployment → **Promote to Production**. Database migrations are additive (`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) to stay backward compatible.
