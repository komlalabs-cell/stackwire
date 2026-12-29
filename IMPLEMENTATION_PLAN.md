# Stackwire — Implementation Plan & Progress Tracker

Use this file to resume accurately across sessions.

## Milestones
- [x] **v0.3.2 (Baseline — Live):** Migrated to `komlalabs-cell/stackwire` & `komlalabs-1740s-projects`, Neon Postgres (`sin1`), CORS & `GET /` fixed, auto `updated_at = NOW()` on `PATCH`, 9 blueprints, CodeMirror SQL Editor, UTM tracker, 16/16 Vitest passing.
- [x] **v0.4.0 — Authentication, OTP & Session Management (COMPLETE — Verified locally, deploying):**
  - `_msb_otp_challenges` (6-digit cryptographically secure OTP, HMAC-SHA256 keyed hash, 5-min expiry, 60s resend cooldown, max 5 attempts, atomic single-use consumption, supersede previous challenges, bound to project + recipient + purpose, no plaintext OTP in prod logs/responses).
  - `_msb_auth_sessions` (multi-session tracking, device/IP metadata, revoke single session, revoke all sessions, refresh token rotation).
  - `_msb_auth_logs` (audit trail of signups, logins, failed logins, OTP requests/verifications, resets, revocations, MFA events).
  - `_msb_auth_settings` (per-project OTP length, expiry, resend cooldown, max attempts, email/SMS provider selection, redirect URLs, email/SMS templates, DLT sender/template IDs, daily spending limit).
  - Provider adapters (`apps/api/src/utils/messaging.ts`): Email (Resend, SendGrid, plus Mailgun/SES/SMTP interfaces) + SMS (Twilio, MSG91 with India DLT fields, Amazon SNS interface) + strict `"Provider configuration required"` response when prod credentials are missing.
  - Project end-user endpoints: `POST /v1/auth/otp/request`, `POST /v1/auth/otp/verify`, `POST /v1/auth/otp/resend`, `POST /v1/auth/logout`, `GET /v1/auth/sessions`, `DELETE /v1/auth/sessions/:id`, `POST /v1/auth/sessions/revoke-all`, `PATCH /v1/auth/password`, `PATCH /v1/auth/users/:id/status` (enable/disable), `GET/PUT /v1/auth/settings`, `GET /v1/auth/logs`, `POST /v1/auth/mfa/totp/enroll`, `POST /v1/auth/mfa/totp/verify`, `POST /v1/auth/invite`.
  - SDK (`packages/sdk`): `auth.signInWithOtp()`, `auth.verifyOtp()`, `auth.resend()`, `auth.signOut()`, `auth.getUser()`, `auth.getSession()`, `auth.refreshSession()`, `auth.updatePassword()`.
  - Studio Dashboard (`apps/web/src/components/AuthConsole.tsx`): Authentication tabs (`Users`, `Providers`, `Email Templates`, `SMS Templates`, `OTP Settings`, `Sessions`, `MFA`, `Security`, `Auth Logs`, `Redirect URLs`).
- [ ] **v0.5.0 — PostgreSQL, Safe SQL Editor & Native RLS (NEXT)**
- [ ] **v0.6.0 — Realtime Multi-Client Delivery & Offline Sync SDK**
- [ ] **v0.7.0 — Storage Enhancements & Disaster Recovery**
- [ ] **v0.8.0 — SDK Polish, Scoped MCP & Developer Experience**
- [ ] **v0.9.0 — Monitoring (P95/P99), Organizations & Enforced Billing**
- [ ] **v0.9.5 — Security Hardening, CI/CD & Load Testing**
- [ ] **v1.0.0 — Verified Production Release**
