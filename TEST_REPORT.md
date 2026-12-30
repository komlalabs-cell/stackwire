# Stackwire Cloud — Test Report (v0.9.5)

## Executed Builds
1. `npm run build:sdk` (`@stackwire/js@0.9.5`): **PASS** — TypeScript ESM + CJS build and `.d.ts` generation succeeded with 0 errors.
2. `npm run build:api` (`@mysuperbase/api@0.9.5`): **PASS** — TypeScript compilation succeeded with 0 errors.
3. `npm run build:web` (`@mysuperbase/web@0.9.5`): **PASS** — Next.js 15.5.29 production build succeeded for all 5 routes (`/`, `/_not-found`, `/classifieds/[key]`, `/dashboard`, `/studio`).

## Automated Vitest Suite (`npm run test:api`)
- **Result**: **24 / 24 PASSED** (2 test files, 0 failed, 0 skipped)
- `src/app.test.ts`: **17 / 17 PASSED** (full v0.1–v0.4 baseline preserved)
- `src/v095-regressions.test.ts`: **7 / 7 PASSED**:
  1. Defect 01: Disabled auth providers (`email_otp`, `sms_otp`, `magic_link`, `anonymous`, `google`, `github`, `email`) strictly return `403` (`provider_disabled`) with zero `devInbox` delivery; re-enabling restores functionality.
  2. TOTP MFA login enforcement: `/v1/auth/login` returns `mfaRequired: true` + `mfaChallengeToken` without `accessToken`; `/v1/auth/mfa/challenge/verify` accepts TOTP and single-use recovery code, and rejects replayed recovery code (`401`).
  3. Defects 03, 04, 05: `/health`, `/llms.txt`, `/v1/mcp/manifest`, `/.well-known/ai-plugin.json`, and `/v1/openapi.json` return version `0.9.5`, canonical HTTPS URLs even behind `x-forwarded-proto: http`, and complete OpenAPI 3.0.3 paths.
  4. Defect 07 & Part 7: Safe project-scoped SQL works by default (`trustedExecution: false`), blocks `_msb_projects` (`403`), keeps arbitrary JS functions blocked (`503`), and verifies saved queries, SQL history, indexes, ERD, TypeScript type generation, and RLS simulation.
  5. Defect 06, Part 8 & 10: Private bucket default (`isPublic: false`), storage upload/move/usage, realtime cursor replay (`?after=<seq>`) and presence, backup SHA-256 integrity checksum, and isolated cross-project restore.
  6. Parts 12, 13, 14: Scoped `read_only` AI token allows `inspect_schema_erd` and blocks `create_table` (`-32603`), `GET /v1/blueprints` returns >=14 blueprints, and `GET /v1/logs/stats` returns real P50/P95/P99 latency metrics.
  7. Defects 09 & 10: `@stackwire/js` awaited query executes **exactly 1** HTTP request, Supabase compatibility mode returns `{ data, error }`, offline writes queue and persist across a simulated restart (new client instance + shared adapter), sync idempotently on reconnect, surface `409` version conflicts without silent overwrite, support manual resolution, and wipe offline state on `signOut()`.

## SDK Packaging Verification
- `npm pack` in `packages/sdk`: **PASS** (`stackwire-js-0.9.5.tgz`, 20.6 kB, 8 files: `README.md`, `package.json`, `dist/index.js`, `dist/index.d.ts`, `dist/offline.js`, `dist/offline.d.ts`, `dist/cjs/index.cjs`, `dist/cjs/offline.cjs`).
- Isolated temp app install (`npm install --offline stackwire-js-0.9.5.tgz`): **PASS** (`ESM_OK` and `CJS_OK` verified).
