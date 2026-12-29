# Stackwire — Current Architecture Audit

- **Audit Date:** 2026-12-30
- **Company:** Komla Labs
- **Repository:** `https://github.com/komlalabs-cell/stackwire` (`main`, commit `6db4305`)
- **Current Deployed Version:** `0.3.2` (verified via `GET https://stackwire-api.vercel.app/health` → `build: 6db430534578`)
- **Live Frontend:** `https://stackwire-web.vercel.app` (HTTP 200)
- **Live Dashboard:** `https://stackwire-web.vercel.app/dashboard` (HTTP 200)
- **Live API:** `https://stackwire-api.vercel.app` (HTTP 200; browser root redirects to web)
- **Database:** Neon PostgreSQL (`neon-lime-cloud`, Free tier, region `sin1` Singapore)

## Monorepo Layout
- `apps/api/` — Fastify 5 + TypeScript ESM backend deployed to Vercel Serverless (`src/app.ts` default handler + `api/index.ts`). Also ships a `Dockerfile` + `docker-compose.yml` for persistent Node.js hosting.
- `apps/web/` — Next.js 15 App Router frontend (`/` storefront/landing, `/dashboard` 3-pane Studio, `/studio` hidden admin console, `/classifieds/[key]` demo route).
- `packages/sdk/` — `@stackwire/js` TypeScript/ESM client SDK (local package, not yet published on npm).

## API Route Modules (17)
`ai.ts`, `auth.ts`, `backups.ts`, `billing.ts`, `developers.ts`, `functions.ts`, `health.ts`, `logs.ts`, `mcp.ts`, `policies.ts`, `projects.ts`, `realtime.ts`, `rest.ts`, `sql.ts`, `storage.ts`, `store.ts`, `tables.ts`.

## Database Model
- **Genuine PostgreSQL** (not JSON emulation): each project gets an isolated PostgreSQL schema `proj_<uuid>` created via `CREATE SCHEMA IF NOT EXISTS`.
- Platform metadata lives in `public._msb_*` tables (`_msb_projects`, `_msb_developers`, `_msb_users`, `_msb_tables`, `_msb_policies`, `_msb_buckets`, `_msb_objects`, `_msb_storage_blobs`, `_msb_functions`, `_msb_logs`, `_msb_backups`, `_msb_auth_tokens`, `_msb_realtime_messages`, `_msb_private_room_members`, `_msb_site_settings`, `_msb_products`, `_msb_orders`, `_msb_analytics_events`).
- **Tenant isolation boundary today:** application-level schema scoping + API key/JWT checks + `_msb_policies` table evaluated inside `rest.ts`. **Gap:** PostgreSQL-native Row-Level Security (RLS) policies and dedicated least-privilege DB roles per project are not yet created inside Postgres itself.

## Authentication Separation
- **Developer Dashboard Auth (`/v1/dev/*`):** stored in `_msb_developers`, 7-day JWT with `projectId: '__platform_dev__'`.
- **Project App End-User Auth (`/v1/auth/*`):** stored in `_msb_users` scoped by `(project_id, email)`, 1h access JWT + 30d refresh JWT, single-session `active_session_id` tracking.
- **Password hashing:** per-user random 16-byte salt + `scrypt` (64-byte key) + `timingSafeEqual`.

## Known Runtime & Infrastructure Constraints
- **Vercel serverless limits:** no long-lived WebSocket connections on Vercel; Realtime relies on HTTP publish/history polling on serverless unless `apps/api` is run on a persistent host via `Dockerfile`.
- **SQL execution (`/v1/sql`):** gated by `STACKWIRE_TRUSTED_EXECUTION=true` (returns HTTP 503 by default).
- **Email/SMS providers:** `RESEND_API_KEY` is supported in code (`utils/email.ts`) but not configured on Vercel yet. No SMS adapter (Twilio / MSG91 / SNS) exists prior to v0.4.0.
- **No CI/CD workflow:** `.github/workflows/` is not yet present.
