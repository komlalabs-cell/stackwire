# Stackwire Cloud — Execution State

- **Active Release Candidate**: `0.9.5` (commercial 1.0.0 remains gated on external npm publish, live OAuth/SMTP/SMS credentials, and live Vercel deployment verification)
- **Previous Independently Reviewed Baseline**: `0.4.0` (commit `9e7ccde0a874a650ea0bc973cab838e136c2246a`)
- **Repository**: `komlalabs-cell/stackwire` (`main`)
- **Workspace Isolation**: All edits, builds, tests, and commits executed in an isolated workspace copy; local `D:\Mysupabase` directory kept 100% untouched per owner instruction.

## Completed Milestones (Implemented & Verified)
1. **Defect 01 — Centralized Auth Provider Enforcement (`PASS`)**: Server-side `enforceAuthProviderEnabled()` blocks disabled `email`, `email_otp`, `sms_otp`, `magic_link`, `google`, `github`, `apple`, `microsoft`, and `anonymous` providers with HTTP `403` (`code: "provider_disabled"`) before challenge creation or `devInbox` delivery.
2. **MFA Login Enforcement (`PASS`)**: Users with TOTP MFA enabled receive `mfaRequired: true` + 5-minute `mfaChallengeToken` (no access token) until verified via `/v1/auth/mfa/challenge/verify` with TOTP or single-use recovery code.
3. **Defect 02 — `@stackwire/js` Packaging (`PASS` local / `BLOCKED` public npm publish)**: Dual ESM + CJS build, `.d.ts` declarations, README with honest tarball/workspace install instructions, verified `npm pack` (20.6 kB, 8 files) and clean import in an isolated sample app (`ESM_OK` + `CJS_OK`).
4. **Defects 03, 04, 05 — Canonical HTTPS URLs, Consistent Version `0.9.5`, Complete OpenAPI 3.0.3 (`PASS`)**: Centralized `release.ts` (`STACKWIRE_VERSION = '0.9.5'`, `getCanonicalApiUrl()` forcing HTTPS for non-local hosts behind reverse proxies), `trustProxy: true`, synced `package.json` versions across root/api/web/sdk, and full OpenAPI 3.0.3 spec in `apps/api/src/utils/openapi.ts`.
5. **Defect 06 — Private Storage Bucket Default (`PASS`)**: API defaults `isPublic: false`; dashboard bucket creation defaults to Private with an explicit warning banner when Public is toggled on; added `/v1/storage/buckets/:bucket/move` and `/v1/storage/usage`.
6. **Defect 07 & Part 7 — Safe Project-Scoped SQL, Native RLS & Schema Tooling (`PASS`)**: `safeProjectSql` enabled by default while `trustedExecution` remains opt-in; SQL runs inside project schema (`SET LOCAL search_path`), blocks `_msb_*`/cross-schema/system statements, supports `readOnly`, `explain`, saved queries (`/v1/sql/saved`), execution history (`/v1/sql/history`), native Postgres RLS sync + `/v1/policies/:table/simulate`, indexes, views, `/v1/schema/erd`, and `/v1/schema/types`.
7. **Defect 08 — Distributed Realtime SSE + Cursor Replay + Presence (`PASS`)**: Monotonic `seq` cursor, `/v1/realtime/messages?after=<seq>`, `/v1/realtime/stream` (SSE with `Last-Event-ID`), `/v1/realtime/presence`, and live auto-subscribing Realtime Inspector in `apps/web` with truthful transport badge (`Live · Server-Sent Events` / `Live · HTTP Polling` / `Offline`).
8. **Defects 09 & 10 — `@stackwire/js` Query Builder & Durable Offline Sync (`PASS`)**: Single-execution thenable `QueryBuilder` (verified 1 HTTP request per `await`), Supabase compatibility mode (`{ data, error }`), durable `OfflineManager` (`IndexedDbOfflineAdapter` + `MemoryOfflineAdapter`), restart persistence, server-side `x-idempotency-key`, `409 version_conflict` optimistic concurrency detection, manual conflict resolution, and `signOut()` offline wipe.
9. **Backups, AI/MCP Scoped Tokens, Blueprints, Monitoring, CI (`PASS`)**: SHA-256 backup integrity checksums + cross-project isolated restore (`/v1/platform/backups/:backupId/restore`), scoped AI tokens (`read_only` default enforced on `/v1/mcp`), 14 one-click blueprints, `/v1/logs/stats` (P50/P95/P99 latency, error rate, active users, OTP, storage, backups), and `.github/workflows/ci.yml`.

## Verification Summary
- `npm run build:sdk`: PASS
- `npm run build:api`: PASS
- `npm run build:web`: PASS
- `npm run test:api`: **24/24 PASS** (`app.test.ts` 17/17 + `v095-regressions.test.ts` 7/7)
- `@stackwire/js` isolated tarball install: PASS (`ESM_OK` + `CJS_OK`)
