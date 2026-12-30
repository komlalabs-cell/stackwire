# Stackwire Cloud — Security Audit (v0.9.5)

## Remediated Security Findings
1. **Auth Provider Bypass (Defect 01 — FIXED)**: Centralized `enforceAuthProviderEnabled()` checks per-project `providers_enabled` before issuing challenges, sending to `devInbox`, or starting OAuth flows. Disabled providers return HTTP `403` (`provider_disabled`).
2. **TOTP MFA Login Enforcement (FIXED)**: `/v1/auth/login` no longer issues an `accessToken` when `mfa_enabled = true`; it issues a 5-minute `mfa_challenge` JWT requiring verification via `/v1/auth/mfa/challenge/verify` (TOTP or single-use SHA-256-hashed recovery code).
3. **Insecure HTTP Generated URLs (Defect 03 — FIXED)**: `trustProxy: true` + `getCanonicalApiUrl()` enforce HTTPS for all non-local hosts in `/llms.txt`, `/v1/mcp/manifest`, `/.well-known/ai-plugin.json`, `/v1/openapi.json`, and OAuth callbacks.
4. **Public-by-Default Storage Buckets (Defect 06 — FIXED)**: Both API (`isPublic: false`) and Dashboard (`newBucketPublic: false` with explicit warning on toggle) default new buckets to private.
5. **Project-Scoped SQL Containment (Defect 07 — FIXED)**: SQL execution runs inside `SET LOCAL search_path TO ${schemaIdent}` (without `public`), enforces `statement_timeout`, supports `readOnly`, and blocks `_msb_*`, cross-project `proj_*`, role/system catalog statements while keeping arbitrary JS execution (`trustedExecution`) disabled by default.
6. **Native PostgreSQL RLS Enforcement (ENHANCED)**: Policy saves sync native `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `CREATE POLICY` rules using `current_setting('stackwire.role', true)` and `current_setting('stackwire.user_id', true)`.
7. **Scoped AI / MCP Tokens (ENHANCED)**: `/v1/ai/tokens` issues SHA-256-hashed `sw_ai_*` tokens defaulting to `['read_only']`; `/v1/mcp` enforces tool scope before execution, blocking schema/SQL mutations for read-only tokens.
8. **Offline Client Data Hygiene (Defect 10 — FIXED)**: `stackwire.auth.signOut()` wipes local offline queues, cached rows, and conflict records via `clearAccountData()`.

## Remaining Security / Operational Controls
- Production secrets (`ADMIN_SECRET`, `JWT_SECRET`, `DATABASE_URL`, S3/R2, SMTP/SMS, OAuth client secrets) remain exclusively in Vercel/runtime environment variables and are never committed to Git.
- Public npm package publication and live production TLS/HSTS header checks remain external deployment steps.
