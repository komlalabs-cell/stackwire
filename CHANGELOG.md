# Changelog

## [0.9.5] - 2026-12-30
### Fixed
- **Defect 01**: Enforced per-project auth provider toggles server-side across Email/Password, Email OTP, SMS OTP, Magic Links, Anonymous Auth, Google, GitHub, Apple, and Microsoft OAuth (`403 provider_disabled`, zero `devInbox` leakage).
- **Defect 02**: Packaged `@stackwire/js` v0.9.5 with dual ESM + CommonJS exports, TypeScript declarations, `README.md`, verified `npm pack` tarball, and isolated sample-app import verification.
- **Defect 03**: Forced canonical HTTPS URLs behind reverse proxies (`trustProxy: true`) across `/llms.txt`, `/v1/mcp/manifest`, `/.well-known/ai-plugin.json`, `/v1/openapi.json`, and OAuth callbacks.
- **Defect 04**: Unified version reporting to `0.9.5` across `release.ts`, `/health`, OpenAPI, MCP manifest, root/api/web/sdk `package.json`, and Dashboard Studio header (with live `/health` API version check).
- **Defect 05**: Expanded `/v1/openapi.json` to a complete OpenAPI 3.0.3 specification covering Auth, OTP, MFA, SQL, Realtime, Storage, Policies, Backups, Logs, and AI tokens.
- **Defect 06**: Changed default storage bucket creation to Private in both API and Dashboard UI with an explicit warning when Public is toggled on.
- **Defect 07**: Separated `safeProjectSql` (enabled by default, project-schema scoped, blocking `_msb_*`/cross-schema queries) from `trustedExecution` (disabled by default for arbitrary JS functions).
- **Defect 08**: Replaced manual-only Realtime Inspector with automatic SSE (`/v1/realtime/stream`) + cursor-polling fallback (`/v1/realtime/messages?after=<seq>`), monotonic sequence cursors, presence endpoints, and truthful transport status badge.
- **Defect 09**: Fixed `@stackwire/js` thenable `QueryBuilder` to cache its single execution promise (zero duplicate HTTP requests on `await`) and added Supabase compatibility mode (`{ data, error }`).
- **Defect 10**: Built durable offline-first sync engine (`packages/sdk/src/offline.ts`) with IndexedDB + Memory adapters, restart persistence, server-side `x-idempotency-key`, `409 version_conflict` optimistic concurrency detection, manual conflict resolution, and `signOut()` local data wipe.

### Added
- TOTP MFA enforcement on `/v1/auth/login` + `/v1/auth/mfa/challenge/verify` with single-use recovery codes.
- SQL saved queries (`/v1/sql/saved`) and execution history (`/v1/sql/history`).
- Native PostgreSQL RLS synchronization + `/v1/policies/:table/simulate`.
- Schema tooling: `/v1/tables/:table/indexes`, `/v1/views`, `/v1/schema/erd`, `/v1/schema/types`.
- Storage object move (`/v1/storage/buckets/:bucket/move`) and usage (`/v1/storage/usage`).
- Backup SHA-256 integrity checksums and cross-project isolated restore (`/v1/platform/backups/:backupId/restore`).
- Scoped AI/MCP tokens (`/v1/ai/tokens`, default `read_only`) and read-only MCP inspection tools.
- 5 new blueprints (14 total): `clinic`, `inventory`, `community`, `field_service`, `events`.
- Real monitoring metrics on `GET /v1/logs/stats` (P50/P95/P99 latency, error rate, active users, OTP, storage, backups).
- Comprehensive regression suite `apps/api/src/v095-regressions.test.ts` (24/24 total API tests passing) and `.github/workflows/ci.yml`.
