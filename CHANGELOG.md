# Changelog

All notable changes to Stackwire are documented in this file.

## [0.4.0] — 2026-12-30
- Added Authentication & OTP schema migrations: extended `_msb_users` (`phone`, `email_verified`, `phone_verified`, `is_disabled`, `last_login_at`, `provider`, `mfa_enabled`, `totp_secret`, `recovery_codes_hash`, `updated_at`) and created `_msb_auth_settings`, `_msb_otp_challenges`, `_msb_auth_sessions`, and `_msb_auth_logs`.
- Added Email & SMS delivery adapters (`apps/api/src/utils/messaging.ts`): Resend, SendGrid, Twilio, MSG91 (with India DLT Sender/Template IDs), plus Mailgun/SES/SNS/SMTP interfaces returning `503 configuration_required` when production credentials are missing. Local `devInbox` is strictly disabled in production (`VERCEL` or `NODE_ENV=production`).
- Added RFC 6238 TOTP MFA helper (`apps/api/src/utils/totp.ts`) with recovery code generation and hashing.
- Added `/v1/auth/settings`, `/v1/auth/otp/request`, `/v1/auth/otp/resend`, `/v1/auth/otp/verify`, `/v1/auth/logout`, `/v1/auth/sessions`, `/v1/auth/sessions/:id`, `/v1/auth/sessions/revoke-all`, `/v1/auth/password`, `/v1/auth/users/:id/status`, `/v1/auth/invite`, `/v1/auth/mfa/totp/enroll`, `/v1/auth/mfa/totp/verify`, and `/v1/auth/logs`.
- Hardened `requireUserJwt`, `POST /v1/auth/refresh`, `POST /v1/auth/reset-password`, and Google OAuth routes to enforce `is_disabled`, session revocation, and refresh token rotation.
- Updated `@stackwire/js` SDK (`v0.4.0`) with `auth.signInWithOtp()`, `auth.verifyOtp()`, `auth.resend()`, `auth.signOut()`, `auth.getSession()`, `auth.refreshSession()`, `auth.updatePassword()`, and `setSession()`.
- Added 10-tab `AuthConsole` component (`apps/web/src/components/AuthConsole.tsx`) wired to real backend endpoints: Users, Providers, Email Templates, SMS Templates, OTP Settings, Sessions, MFA, Security, Auth Logs, and Redirect URLs.
- Added comprehensive `v0.4.0` Vitest suite (17/17 passing).

## [0.3.2] — 2026-12-30
- Fixed `GET /` on `stackwire-api` (`export default handler` in `apps/api/src/app.ts`) for Vercel Fastify runtime.
- Added browser redirect from `https://stackwire-api.vercel.app/` to `https://stackwire-web.vercel.app`.
- Verified Neon Postgres (`sin1`), CORS, and `/health` live.

## [0.3.1] — 2026-12-30
- Fixed automatic `updated_at = NOW()` on `PATCH /v1/rest/:table`.

## [0.3.0] — 2026-12-30
- Replaced JSON import attribute in `health.ts` (fixed Vercel `FUNCTION_INVOCATION_FAILED`).
- Added Password Show/Hide (`Eye`/`EyeOff`) toggles, Forgot Password, Developer Email Confirmation, minimal signup, and `v0.3.0` version badge.
- Added `UNLIMITED_DEMO_EMAILS` (`avitsolutionstech@gmail.com` → `custom` tier).
- Migrated repository to `komlalabs-cell/stackwire` and Vercel to `komlalabs-1740s-projects`.

## [0.2.0] — Earlier
- Added 9 one-click blueprints (`lms`, `erp`, `store`, `chat`, `quiz`, `booking`, `crm`, `blog`, `restaurant`), MCP tools (`list_blueprints`, `apply_blueprint`), CodeMirror 6 SQL Editor, Policies (RLS) UI, Realtime inspector, daily backup snapshots + Restore, UTM social tracker, realistic hero photo, and security hardening.
