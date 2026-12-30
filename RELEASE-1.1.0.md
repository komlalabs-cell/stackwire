# Stackwire 1.1.0 | Komla Labs operating guide

Use the existing stackwire-api and stackwire-web projects. No provider keys are in the release. Add values privately to stackwire-api in Vercel → Settings → Environment Variables → Production. Redeploy after changes. Never put secrets in a browser bundle, commit, log or support chat.

## Before onboarding production users

1. Configure Resend for dashboard verification and account recovery using RESEND_API_KEY and RESEND_FROM_EMAIL with a verified sender. Verify receipt using an account you control. Old Studio confirmation and recovery links must be reissued. Studio recovery is unavailable without a provider. Public client reset responses remain generic. Review account activity from earlier releases and revoke unfamiliar sessions. Review existing API keys if any account activity is unexpected.
2. To enable SMS or WhatsApp, follow the [phone OTP guide](RELEASE-1.0.0.md). Set PHONE_OTP_PROJECT_IDS to the allowed project IDs. For MSG91 set MSG91_AUTH_KEY, MSG91_SENDER_ID, MSG91_TEMPLATE_ID and the matching MSG91_OTP_VARIABLE. For WhatsApp use TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM and TWILIO_WHATSAPP_CONTENT_SID. Use a consented test number. Confirm provider acceptance, actual arrival, expiry and resend. Check the carrier status separately. Budget for shared IP limits and the 500-attempt default daily project limit before a school launch.
3. Enable automatic snapshots with CRON_SECRET. Use a private high-entropy value. Confirm a successful run at 02:00 UTC / 07:30 IST and the latest snapshot time under Billing & Logs. Seven database snapshots are retained. Test manually first. A scheduled route returning 503 indicates at least one project failed. Review its latest backup before retrying.
4. Configure off-site archiving with a separate private S3 bucket, preferably in another account. Set BACKUP_BUCKET, BACKUP_REGION, BACKUP_ACCESS_KEY_ID, BACKUP_SECRET_ACCESS_KEY and optionally BACKUP_ENDPOINT for a compatible HTTPS endpoint. Grant only put and get on stackwire/* and enforce encryption, versioning, retention and lifecycle rules. Require server-side AES256 support. A verified status requires a matching compressed checksum and full decompressed readback. Failed copies keep the local snapshot. The cloud copy does not expire with the seven local snapshots.
5. Optional checkout needs STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and a subscription price configuration. Use a sandbox first. Register /v1/billing/stripe-webhook for checkout.session.completed. Confirm signed paid events, replay handling and plan assignment. Subscription cancellations, refunds and renewals need separate lifecycle handling before commercial billing.
6. Set PUBLIC_API_URL and PUBLIC_WEB_URL for custom domains. Register exact HTTPS project redirects. Use the project anonymous key for Google sign-in. Read project accessToken and refreshToken from the URL fragment, then clear it promptly. Studio handles its own callback. Enable OAuth only after verifying provider configuration. Rotate old application keys where appropriate.

## Recovery drill

Build with npm run build:api. Run on an isolated trusted computer and protect downloaded snapshots like the source data. The drill creates a disposable in-memory target, compares counts, then closes it. Use read-only cloud credentials for the archive test.

    node scripts/restore-drill.mjs --file /protected/path/snapshot.json
    node scripts/restore-drill.mjs --archive stackwire/PROJECT_UUID/BACKUP_UUID.json.gz

Archive key identifiers come from the project and snapshot list. The readback limit is 128 MiB uncompressed. Larger datasets need provider-native backup tools. The restore merges rows by ID, preserves existing policies and refuses invalid checksums. It covers application tables and policies only. Also maintain independent PostgreSQL recovery and file backups covering identities, blobs, auth settings, database constraints, functions and triggers. No guaranteed recovery window or disaster recovery time has been measured.

## Reliability and usage

- GET /health performs a live SELECT and returns Server-Timing for the database portion. GET /v1/platform/readiness needs the platform administrator header. Pool statistics are per running instance. STACKWIRE_POOL_MAX defaults to 6 and accepts 1 through 30. Size the total across all replicas and use a pooled connection URL. Authentication and application rate limits remain enabled in production.
- Billing & Logs uses service-scoped /v1/logs/stats. Set all four numeric rates in INR to enable the estimate. COST_SMS_INR and COST_WHATSAPP_INR are per accepted code, COST_REQUEST_1K_INR per thousand logged project requests and COST_STORAGE_GIB_MONTH_INR per GiB-month. Storage uses current file and snapshot bytes divided by 30 days. The estimate excludes compute, egress, database rows, independent archives, taxes and provider fees. Blank values leave the estimate unavailable.
- Use the repository SDK after npm run build:sdk. Enable offline sync after setting the session. For competing edits use eq('id', id).update(values, {expectedUpdatedAt: row.updated_at}). A 409 requires user conflict resolution. Omit server-managed updated_at from the write payload. The Web Locks API coordinates IndexedDB writers in supported browser tabs on the same origin. Use one writer on older browsers. Different devices share changes after reconnect via the server. Persist realtime cursors and re-read missed changes. This does not merge arbitrary documents automatically.

## Verification

The GitHub Actions workflow **Stackwire isolated PostgreSQL rehearsal** runs from the rehearsal branch or by manual dispatch. It creates temporary PostgreSQL 16, compiles the SDK and API, tests the API, then starts two HTTP servers connected to the same database. It verifies cross-instance login, conflicting device edits, 500 and 1,000 synthetic candidates across five waves, 1,500 graded receipts, isolated restore and a 60-second chat replay. Exam users are pre-authenticated. The synthetic runner raises the general per-IP limit for loopback only. It does not use production secrets.

For local regression checks after installing workspace dependencies, run

    npm run build:api
    npm run build:sdk
    npm test --workspace=apps/api -- --no-file-parallelism --testTimeout 30000 --hookTimeout 30000
    NODE_ENV=test node scripts/cbt-load.mjs
    NODE_ENV=test node scripts/realtime-soak.mjs

Run a separate full-duration staging exam with representative devices, external connections, production rate limits, your hosting plan and actual messaging before committing to exam capacity. Obtain an independent security review before using sensitive customer data. The release tests are engineering checks, not a compliance certification.
