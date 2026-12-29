# Stackwire — Test Report

## v0.4.0 — Authentication, OTP, Sessions, TOTP MFA & Auth Logs (2026-12-30)
- `npm run build:api` (`tsc`): **PASS**
- `npm run test:api` (Vitest + PGlite in-memory Postgres): **17 / 17 PASS**
  - Includes full `v0.4.0` Auth & OTP lifecycle test covering:
    - Per-project auth settings `PUT`/`GET /v1/auth/settings` (DLT sender/template IDs, OTP limits, redirect URLs, provider toggles)
    - Email OTP request via local `devInbox` (zero plaintext OTP in API responses)
    - Resend cooldown enforcement (`429`)
    - Invalid OTP rejection (`401`)
    - Valid Email OTP verification creating verified user + tracked session
    - Single-use OTP replay rejection (`400`)
    - SMS OTP request via local `devInbox`
    - Max-attempts lockout (`429`) after 3 invalid attempts
    - TOTP MFA enrollment (8 recovery codes + `otpauth://` URI), invalid reject (`401`), valid RFC 6238 code verify (`200`)
    - Refresh token rotation & replay rejection (`401`)
    - Session listing (`GET /v1/auth/sessions`)
    - Disabling user (`PATCH /v1/auth/users/:id/status`) immediately blocking `/v1/auth/me` (`403`)
    - Auth audit logs (`GET /v1/auth/logs`) recording events with zero plaintext OTP leakage
    - User invite (`POST /v1/auth/invite`)
- `npm run build:sdk` (`tsc` for `@stackwire/js@0.4.0`): **PASS**
- `npm run build:web` (`next build` Next.js 15.5.29): **PASS**
- **Untested / Blocked by external configuration:**
  - Live email OTP delivery via Resend/SendGrid/Mailgun/SES/SMTP (`RESEND_API_KEY` / `SENDGRID_API_KEY` not configured on Vercel)
  - Live SMS OTP delivery via Twilio/MSG91/SNS (`TWILIO_*` / `MSG91_*` not configured on Vercel)
  - Live Google OAuth callback (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` not configured)
  - End-to-end Playwright browser run against deployed UI

## Baseline (v0.3.2 — Verified 2026-12-30)
- `npm run build:api`: **PASS**
- `npm run test:api`: **16 / 16 PASS**
- `npm run build:web`: **PASS**
- Live probes:
  - `GET https://stackwire-api.vercel.app/` → **200 OK** (redirects HTML browsers to `stackwire-web.vercel.app`)
  - `GET https://stackwire-api.vercel.app/health` → **200 OK** (`version: "0.3.2"`, `build: "6db430534578"`)
  - `GET https://stackwire-web.vercel.app/` → **200 OK**
  - `GET https://stackwire-web.vercel.app/dashboard` → **200 OK**
  - `OPTIONS https://stackwire-api.vercel.app/v1/dev/signup` (`Origin: https://stackwire-web.vercel.app`) → **204 No Content**
