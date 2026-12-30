# Stackwire Cloud — Feature Parity Matrix (v0.9.5)

| Capability | Supabase Benchmark | Stackwire v0.9.5 Status | Classification | Notes |
|---|---|---|---|---|
| Project-scoped Postgres schemas | Isolated DB/schema | Schema-per-project (`proj_*`) | PASS | Verified isolation in `app.test.ts` |
| Safe SQL Editor + History + Saved Queries | SQL Editor | `/v1/sql`, `/v1/sql/saved`, `/v1/sql/history` | PASS | Blocks `_msb_*` & cross-schema; `readOnly` & `explain` |
| Row-Level Security (RLS) | Native Postgres RLS | Native `ENABLE ROW LEVEL SECURITY` + `CREATE POLICY` + Simulator | PASS | `policies.ts` + `/v1/policies/:table/simulate` |
| Indexes, Views, ERD & TS Typegen | Studio + CLI gen types | `/v1/tables/:t/indexes`, `/v1/views`, `/v1/schema/erd`, `/v1/schema/types` | PASS | Outputs Supabase-compatible `Database` TS interface |
| Auth: Email/Password, OTP, Magic Link, Anonymous | GoTrue Auth | Server-enforced per-project toggles + dev inbox | PASS | Live SMTP/SMS/OAuth requires external provider creds |
| Auth: OAuth (Google, GitHub, Apple, Microsoft) | OAuth Providers | `/v1/auth/google`, `/v1/auth/oauth/:provider` | PARTIAL | Toggle enforcement + honest 503 when unconfigured; live creds external |
| Auth: TOTP MFA + Recovery Codes | MFA | Enforced on `/login` + `/v1/auth/mfa/challenge/verify` | PASS | Verified single-use recovery code + replay block |
| REST Data API + Idempotency + Optimistic Concurrency | PostgREST | `/v1/rest/:table`, `x-idempotency-key`, `x-expected-updated-at` (`409`) | PASS | Verified in `v095-regressions.test.ts` |
| Realtime Broadcast + Presence | Realtime WebSockets | DB outbox `seq` cursor + SSE `/v1/realtime/stream` + Polling + Presence | PASS | Serverless-safe (no broken in-memory WS assumption) |
| Storage Buckets + Signed URLs + Move + Usage | Storage | Private by default, signed URLs, `/move`, `/usage` | PASS | S3/R2 & local/PG drivers supported |
| Edge Functions | Deno Edge Functions | Opt-in `trustedExecution` sandbox | PARTIAL | Intentionally gated unless operator opts in |
| Backups & Restore | PITR / Daily Backups | JSON snapshots + SHA-256 checksum + cross-project restore | PASS | Tested in `v095-regressions.test.ts` |
| `@stackwire/js` SDK + Offline-First Sync | `@supabase/supabase-js` | Dual ESM/CJS, single-exec thenable, Supabase compat, durable offline sync | PASS (local) | Public npm publish requires npm auth |
| AI / MCP Scoped Integration | MCP Server | Scoped AI tokens (`read_only` default), OpenAPI 3.0.3, canonical HTTPS | PASS | Verified read/write scope enforcement |
| Monitoring & Metrics | Reports & Logs | `/v1/logs/stats` (P50/P95/P99, errors, users, OTP, storage, backups) | PASS | Verified in automated tests |
