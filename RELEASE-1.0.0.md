# Stackwire 1.0.0 operator guide

This is a combined release from 0.9.7. Version 1.0.0 labels the software. Capacity and message delivery must be verified in each environment.

## 0.9.8 • Phone sign-in

1. In Vercel, open the Komla Labs **stackwire-api** project → Settings → Environment Variables. Choose Production, use sensitive storage for credentials, and redeploy the API after changes. Keep provider credentials off the web project and client devices.
2. Set **PHONE_OTP_PROJECT_IDS** to the comma-separated Stackwire project UUIDs authorized to use your messaging account. Scope the provider account, templates, spend limits and approved destinations accordingly. The API denies production phone sends by default.
3. Configure the chosen transport. One phone transport is active per project. Keep email configured separately.

| Phone transport | API environment variables | Provider setup |
| --- | --- | --- |
| MSG91 SMS | MSG91_AUTH_KEY, MSG91_SENDER_ID, MSG91_TEMPLATE_ID, MSG91_OTP_VARIABLE | Use a registered sender and approved SMS flow. The last setting defaults to OTP. Match its case to the single code variable in the flow. Project sender and template override server defaults. |
| WhatsApp via Twilio | TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_FROM, TWILIO_WHATSAPP_CONTENT_SID | Use an approved WhatsApp sender in international format and an approved authentication template with variable 1 for the code. Obtain recipient consent before sending. |
| Twilio SMS | TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER | Provision a sender authorized for the destination. |

4. In the Stackwire project authentication console choose the phone provider, save OTP settings and enable Phone OTP in Providers. Use a consented test number with country code, such as +91 followed by the ten digits. Test request, verify, expired code and resend. Gateway subscriptions, message credits and regulatory approvals are separate. WhatsApp support covers authentication templates only.
5. POST /v1/auth/otp/request with the project anon key in x-api-key and JSON containing phone and purpose. POST /v1/auth/otp/verify with the same fields plus code. If mfaRequired is true, complete the MFA challenge before treating the user as signed in. A 429 indicates cooldown or quota, 502 indicates gateway failure and 503 indicates missing configuration. Use /v1/auth/otp/resend after cooldown. No blind retries of chargeable messages.
6. GET /v1/auth/otp/{challengeId}/delivery with the server-side service key. The legacy sent status means gateway acceptance. Twilio status is looked up on demand. For MSG91 use the reference in the gateway console. Unknown status does not prove delivery.
7. Default budget is 500 OTP attempts per rolling 24 hours including failed dispatches. For 1,000 students plus one resend apiece plan at least 2,000 plus other account traffic. Prefer staggered pre-login. Verify shared school network limits before the exam. A trusted application server can sign separate client buckets using the existing x-sw-client relay. Never embed service keys in browsers.

## 0.9.9 • Reconnect and offline changes

Build the repository SDK with npm run build:sdk. This release does not publish to npm. Save the last successfully processed sequence per user and channel. Pass it as the after option on realtime.subscribe. Use HTTP publish for persisted events. WebSocket-only broadcasts are ephemeral. Private rooms require authenticated polling.

Enable offline storage after setting each session. Account changes invalidate in-flight queue work and require offline.enable() again. Use one sync writer per account. This release does not coordinate concurrent IndexedDB writers across tabs. Use a stable x-idempotency-key on REST POST and reuse it only with the same payload. Changed payloads return 409. Drain pending pre-upgrade operations first because the receipt namespace has changed.

## 0.9.10 • Restore and recovery

Create a fresh snapshot and download a separate protected copy. On the API project add a unique, random 32-byte CRON_SECRET as a sensitive production variable and redeploy. Confirm the scheduled run at 02:00 UTC (07:30 IST) in Vercel logs and verify the new snapshot appears. Seven snapshots per project are retained in the same database. Maintain separate database and object-store backups.

New snapshots use repeatable reads and a canonical checksum. Restore validates before any write, merges missing IDs and preserves existing policies. It rolls back on SQL failure. Legacy snapshots without the new checksum remain downloadable for manual recovery and cannot use one-click restore. Test on a separate empty project. Check data, permissions and constraints before cutover. This table merge does not recover users, object bytes, triggers, functions or foreign keys. A checksum detects accidental damage and is not a signature.

## 0.9.11 • Application templates and exams

New templates cover exam attempts, classifieds review, and private matching safety records. ERP adds expenses and the store adds payment events. Applications must still enforce consent, moderation, settlement and entitlement rules. Existing policies are preserved when applying blueprints. Review older LMS score and store order write permissions explicitly.

Apply the cbt blueprint in a clean project. Keep sw_exam_attempts service-only. From the server, insert one row for each assignment with user_id, exam_id, opens_at, deadline (ISO timestamps), revision 0 and answer_key (a JSON array of 1–500 zero-based option indexes). Send only the assigned row ID and question content to the student. Keep keys outside public tables.

Use x-api-key plus the student's bearer token. GET /v1/cbt/attempts/{id} resumes a sheet. PUT the full sheet on every autosave. Use null for unanswered questions. Example for three questions

    {"revision":0,"answers":[0,null,2],"submit":false}

Serialize saves and retain the returned revision. On 409 reload and resolve differences. Set submit to true for final grading. Persist the receipt. Repeating a final submission with identical answers returns the same receipt. Results are available to the service via the private table. No automatic submission after deadline. This API is separate from the existing Election Control quiz.

## 0.9.12 to 1.0.0 • Verification

Run in an isolated checkout with dependencies installed and no real credentials or database URL.

    npm run build:sdk
    npm run build:api
    npm run test:api -- --no-file-parallelism --testTimeout 30000 --hookTimeout 30000
    NODE_ENV=test node scripts/cbt-load.mjs
    NODE_ENV=test node scripts/realtime-soak.mjs

Local PGlite exam runs used pre-authenticated users and 50 questions. Each wave checks start, autosave, resume, submit, retry and unique graded receipts. All 7,500 requests passed across 500 and 1,000 candidates. Submit p95 was 2.946 and 7.446 seconds respectively. These figures exclude external networks, production rate limiting, provider latency and hosted database pool limits.

Before a high-stakes rollout, run an isolated hosted rehearsal with real rate limits and a shared-network cohort. Measure sign-in, repeated autosaves, timeouts and final submission latency. Reconcile every receipt, simulate network recovery, test actual carriers and restore a backup independently. Verify operating costs and monitor errors before increasing traffic.
