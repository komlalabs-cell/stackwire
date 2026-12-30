# Stackwire Cloud — Master Requirements Tracker (v0.9.5)

| Area | Requirement | Status | Verification Evidence |
|---|---|---|---|
| Defect 01 | Server-side auth provider toggle enforcement across all providers | PASS | `v095-regressions.test.ts` (403 + zero devInbox leak) |
| Defect 02 | `@stackwire/js` dual ESM/CJS packaging, types, pack & isolated install | PASS (local) / BLOCKED (npm publish) | `npm pack` + isolated sample app ESM/CJS import |
| Defect 03 | Canonical HTTPS URLs on `/llms.txt`, MCP manifest, AI plugin, OpenAPI, OAuth | PASS | `v095-regressions.test.ts` with `x-forwarded-proto: http` |
| Defect 04 | Consistent `0.9.5` version across `/health`, manifests, OpenAPI, SDK, Web | PASS | `release.ts`, all `package.json`, `dashboard/page.tsx` |
| Defect 05 | Complete OpenAPI 3.0.3 spec covering Auth/OTP/MFA/SQL/Realtime/Storage/AI | PASS | `apps/api/src/utils/openapi.ts` + automated test |
| Defect 06 | Storage buckets private by default in API & Dashboard with public warning | PASS | `storage.ts`, `dashboard/page.tsx`, automated test |
| Defect 07 | Safe project-scoped SQL enabled by default; arbitrary JS stays gated | PASS | `sql.ts`, `config.ts`, `app.test.ts`, `v095-regressions.test.ts` |
| Defect 08 | Distributed Realtime SSE + cursor polling + presence + live Inspector | PASS | `realtime.ts`, `dashboard/page.tsx`, automated test |
| Defect 09 | Single-execution thenable SDK queries + Supabase compatibility mode | PASS | `packages/sdk/src/index.ts`, `requestCount === 1` test |
| Defect 10 | Durable offline sync queue, restart recovery, idempotency, conflict resolution, signOut wipe | PASS | `packages/sdk/src/offline.ts`, `rest.ts`, automated test |
| Security | TOTP MFA login enforcement + single-use recovery codes | PASS | `auth.ts`, `auth-advanced.ts`, automated replay test |
| Database | Native Postgres RLS sync + simulator, indexes, views, ERD, TS types | PASS | `policies.ts`, `tables.ts`, automated tests |
| Backups | SHA-256 snapshot integrity + cross-project isolated restore | PASS | `backups.ts`, automated restore test |
| AI / MCP | Scoped AI tokens (`read_only` default), read-only MCP inspection tools | PASS | `mcp.ts`, automated read allowed / write blocked test |
| Blueprints | 14 one-click blueprints (added clinic, inventory, community, field_service, events) | PASS | `blueprints.ts`, `GET /v1/blueprints` test |
| Monitoring | Real P50/P95/P99 latency, error rate, active users, OTP, storage, backups | PASS | `GET /v1/logs/stats` automated test |
| CI/CD | Reproducible GitHub Actions workflow | PASS | `.github/workflows/ci.yml` |
| Production | Live Vercel deployment, public npm publish, live SMTP/SMS/OAuth creds | BLOCKED / EXTERNAL | Documented in `REMAINING_BLOCKERS.md` |
