# Stackwire — Feature Parity Matrix (vs. Supabase Benchmark)

Status legend:
- `WORKING AND VERIFIED`
- `IMPLEMENTED BUT UNVERIFIED`
- `PARTIALLY IMPLEMENTED`
- `MISSING`
- `BLOCKED BY EXTERNAL CONFIGURATION`

| Area | Feature | Status (v0.3.2 Baseline) | Notes |
| :--- | :--- | :--- | :--- |
| **Core DB** | Genuine Postgres schemas & tables | WORKING AND VERIFIED | `proj_<uuid>` schemas, FK/unique/nullable support |
| **Core DB** | Auto `created_at` & `updated_at` on `PATCH` | WORKING AND VERIFIED | Fixed in v0.3.1 (`rest.ts`) |
| **Core DB** | Views, triggers, functions, extensions UI | MISSING | Planned for v0.5.0 |
| **Core DB** | Visual ERD / relationship diagram | MISSING | Planned for v0.5.0 |
| **SQL Editor** | CodeMirror 6 SQL Editor + autocomplete | WORKING AND VERIFIED | Built in `apps/web/src/app/dashboard/page.tsx` |
| **SQL Editor** | Execution on deployed API | BLOCKED BY EXTERNAL CONFIGURATION | Returns 503 unless `STACKWIRE_TRUSTED_EXECUTION=true`; safe least-privilege roles planned for v0.5.0 |
| **RLS / Access** | App-layer table policies (`public`, `authenticated`, `owner`, `service_only`) | WORKING AND VERIFIED | Private by default in Studio & API |
| **RLS / Access** | PostgreSQL-native RLS policies & DB roles | MISSING | Planned for v0.5.0 |
| **Auth** | Project-isolated Email + Password signup/login/refresh | WORKING AND VERIFIED | Covered by Vitest |
| **Auth** | Developer email verify + password reset | IMPLEMENTED BUT UNVERIFIED | Added in v0.3.0; real email needs `RESEND_API_KEY` |
| **Auth** | Email OTP (6-digit, hashed, atomic, rate-limited) | WORKING AND VERIFIED | Verified in Vitest (`devInbox`); live email requires `RESEND_API_KEY` or `SENDGRID_API_KEY` |
| **Auth** | SMS OTP (Twilio / MSG91 DLT / SNS adapter) | WORKING AND VERIFIED | Verified in Vitest (`devInbox`); live SMS requires `TWILIO_*` or `MSG91_*` |
| **Auth** | Sessions list & revoke, disable/ban user, password change, auth logs | WORKING AND VERIFIED | Refresh rotation + immediate access-token revocation verified in Vitest |
| **Auth** | TOTP MFA & recovery codes | WORKING AND VERIFIED | RFC 6238 enroll/verify + hashed recovery codes verified in Vitest |
| **Auth** | Google OAuth | BLOCKED BY EXTERNAL CONFIGURATION | Code exists; requires Client ID/Secret |
| **Auth** | Apple / GitHub / Microsoft OAuth, Passkeys | MISSING | Future milestone |
| **REST API** | Auto CRUD, filters, sort, pagination, upsert, count, joins | WORKING AND VERIFIED | Covered by Vitest |
| **Storage** | Private/public buckets, Postgres blob, signed URLs, delete | WORKING AND VERIFIED | S3/R2 adapter exists |
| **Storage** | Google Drive archiving, malware scan, resumable multipart | MISSING | Planned for v0.7.0 |
| **Realtime** | HTTP publish & message history | WORKING AND VERIFIED | Works on Vercel |
| **Realtime** | Cross-tab auto-delivery without manual refresh | PARTIALLY IMPLEMENTED | Requires persistent WS host or SSE/polling auto-stream (v0.6.0) |
| **Offline Sync** | SDK IndexedDB queue + retry + conflict detection | MISSING | Planned for v0.6.0 |
| **Functions** | Sandboxed JS invocation | BLOCKED BY EXTERNAL CONFIGURATION | Intentionally gated by `STACKWIRE_TRUSTED_EXECUTION=true` |
| **Backups** | Manual JSON snapshot + rolling 7 + restore + cron route | WORKING AND VERIFIED | Cron needs `CRON_SECRET` in Vercel |
| **Backups** | Logical `pg_dump` / PITR / encrypted off-site backups | MISSING | Planned for v0.7.0 |
| **Orgs & Billing** | Multi-tier plans, Stripe checkout/webhook, AU PayID, IN UPI | PARTIALLY IMPLEMENTED | Live Stripe needs env keys |
| **Monitoring** | Logs + success rate + avg latency panel | WORKING AND VERIFIED | P95/P99 & alerting planned for v0.9.0 |
| **AI & MCP** | `/v1/mcp`, `/v1/mcp/manifest`, `/.well-known/ai-plugin.json`, `/llms.txt`, 9 blueprints | WORKING AND VERIFIED | Tested in Vitest |
| **CI/CD** | GitHub Actions workflow | MISSING | Planned for v0.9.5 |
