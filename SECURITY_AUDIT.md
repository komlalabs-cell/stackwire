# Stackwire — Security Audit (v0.3.2 Baseline)

## Strengths Verified
- Passwords hashed with per-user random 16-byte salt + `scrypt` (64-byte key) + `timingSafeEqual` (`apps/api/src/utils/crypto.ts`).
- Production startup refuses missing `DATABASE_URL` or weak/default/identical `JWT_SECRET` / `ADMIN_SECRET` (`apps/api/src/config.ts`).
- Strict security headers enabled on both `apps/web` (`next.config.ts`) and `apps/api` (`src/app.ts`): `HSTS`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`.
- Rate limiting enabled globally (`300/min/IP`) and on auth routes (`20/min/IP`) with memory pruning.
- Production-safe global error handler suppresses stack traces when `NODE_ENV=production`.
- Zero `dangerouslySetInnerHTML`, `innerHTML`, `eval`, or `new Function` found in `apps/web/src`.
- New tables and storage buckets default to **private (`service_only`)**.
- Arbitrary SQL and custom JS execution are disabled unless `STACKWIRE_TRUSTED_EXECUTION=true`.
- `.env`, `.env.local`, and `.env.*` (except `!.env.example`) are ignored by Git.

## Findings & Planned Remediations
| Severity | Finding | Plan |
| :--- | :--- | :--- |
| **High** | Cross-project isolation relies on application-level checks (`search_path` + `_msb_policies`), not dedicated least-privilege PostgreSQL roles + native RLS. | v0.5.0 |
| **High** | Rate limiting is in-memory per serverless instance (not distributed across Vercel instances). | v0.4.0 (Postgres-backed OTP/auth rate limit) + v0.9.5 |
| **Medium** | No OTP challenge table, attempt lockout, or atomic single-use consumption yet. | **v0.4.0 (now)** |
| **Medium** | No server-side session revocation list / `sessions` table (only single `active_session_id` column). | **v0.4.0 (now)** |
| **Medium** | No persistent auth audit log (`_msb_auth_logs`). | **v0.4.0 (now)** |
| **Medium** | `ADMIN_SECRET` and `JWT_SECRET` were printed in an earlier session chat log during setup — operator should rotate both in Vercel before production launch with real voter/financial data. | Manual operator step |
| **Medium** | `RESEND_API_KEY` and `CRON_SECRET` not yet configured on `stackwire-api` in Vercel. | External config |
| **Low** | No GitHub Actions CI/CD or automated `npm audit` gate yet. | v0.9.5 |
