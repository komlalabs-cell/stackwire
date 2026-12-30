# Stackwire 1.2.0 · Komla Labs

## Deployment boundaries

The existing web and API projects serve Studio and the backend. Keep stackwire-exam-staging separate. An ordinary preview can inherit production environment variables. Never run exam fixtures against a preview or live customer database. The rehearsal workflows accept only disposable loopback PostgreSQL on a GitHub runner. No secrets are needed for them.

Before deploying a dedicated staging API, provision a fresh empty Neon project with its own database role. Link only that project to stackwire-exam-staging. Configure a pooled DATABASE_URL, unique JWT_SECRET and ADMIN_SECRET of at least 32 characters each, PUBLIC_API_URL, PUBLIC_WEB_URL and a narrow CORS_ALLOWED_ORIGINS list in the staging project. Confirm the Neon project and endpoint differ from production without copying credentials into logs. Build from apps/api. Keep live delivery and payment keys absent. Confirm normal requests with one synthetic account and a disposable project. Follow [Vercel's load test rules](https://vercel.com/docs/production-checklist) before any hosted load test. The free hosting configuration is for non-commercial evaluation.

## What changed

- Exam reads avoid write locks. One conditional statement saves an answer sheet. Final submissions in the same event-loop turn can share a query for up to 64 distinct attempts in one project. Grade calculation and deadline enforcement stay on the database server. The browser receives neither answer keys nor scores.
- Email login checks passwords asynchronously. Refresh token consumption and replacement are atomic. A temporary write failure returns 503 and rolls back the revocation. Retry after the indicated delay. Serialize refresh per device and save the new token pair together.
- GET /status reports only the current API and database probe. Studio /status rechecks every minute while open. A request reaching a failed cold start may be unreachable. No uptime percentage or hosted capacity is implied.
- Billing & Logs shows plan storage usage, delivery configuration and project warnings. The allowance is an application quota. It does not grant extra cloud capacity. Request logs are best effort. Never invoice from log counts alone.
- Developer demo upgrades now require verification and explicit inclusion in UNLIMITED_DEMO_EMAILS. Existing account tiers remain unchanged by the migration.

## Shared school networks

Use a trusted Node school server that has validated an admission record before sign-in. The server associates the browser with a stable, server-issued enrollment ID, and rejects invented IDs. Rate limit admission independently. Keep the service key on the server. Create a separate client per student session. Never forward a client-supplied relay header.

```ts
import { createClient } from '@stackwire/js'
import { schoolRelayFetch } from '@stackwire/js/server'

const client = createClient(apiOrigin, anonKey, {
  fetch: schoolRelayFetch(apiOrigin, serviceKey, verifiedEnrollmentId)
})
```

Build the SDK from this repository and install its local package. The helper requires HTTPS and an anonymous project key. It signs a distinct opaque rate-limit bucket, checks the request origin and refuses redirects. It grants no authenticated student rights. Direct calls from a shared campus IP still share limits. Confirm the school's gateway integration before an exam.

Provision assignments on a trusted server. Send a full array of zero-based choices with null for unanswered questions and the latest revision. Serialize writes. On conflict read the latest attempt and reconcile edits before saving. An identical retry of a submitted sheet returns the original receipt. Preserve the receipt and reconcile the roster after every exam. Never display completion until the server acknowledges it. Offline drafts do not extend a deadline.

## Operations and provider setup

Follow [the existing deployment guide](RELEASE-1.1.0.md) for secret names, snapshot storage, pricing inputs and recovery. Provider secrets belong in deployment settings only.

1. GET /v1/platform/readiness requires the admin header. It includes per-instance connection queue and error warnings. Monitor independently from another host for complete outages.
2. Configure CRON_SECRET and the private archive credentials from the existing guide. Daily snapshots cover application tables and policies. Separately protect auth, platform and object data. Verify a private archive with the isolated restore drill. Never store private backups in the repository.
3. Optional STACKWIRE_ALERT_URL accepts an HTTPS POST from the daily backup job when backup failures, logged server errors or pool warnings are present. The JSON contains event, backupFailures, serverErrors and poolAlerts. Delivery failures return a failed job status. This requires an actual receiving endpoint.
4. MSG91 and WhatsApp require their respective keys, templates, project allowlisting and a consented device test. Configuration indicators do not confirm actual delivery.
5. Leave payment keys absent on free hosting. For a future permitted sandbox, subscribe to checkout.session.completed, checkout.session.async_payment_succeeded, customer.subscription.updated and customer.subscription.deleted. New checkouts attach Stackwire metadata to the subscription. Access requires a signed paid event. Past due retains access during dunning. Unpaid, paused and ended subscriptions no longer confer paid access. Verify Stripe metadata for older subscriptions before enabling automation. Review manual grants, refunds, disputed payments, in-place price changes and reconciliation separately. No live billing is activated by installing this release.

## Repeatable QA

From GitHub Actions use **Stackwire full exam QA** for the pinned 1.1.0 control and current candidate with fresh databases on the same runner. **Stackwire five-minute exam and refresh** includes rotation halfway through a five-minute answer window. Both use two HTTP listeners in one process, one server-signed bucket per synthetic student, staggered password login, 50 questions, 50,000 saves, 100 rejected stale writes, resume, grouped submission, retry and snapshot restoration into another project. Re-run the latter with the release branch selected to include current changes. GitHub hosted runner timing varies.

These tests exclude an entire school network, full-length proctored exams, mobile radio conditions, cloud autoscaling and infrastructure failover. Before selling hosted service, verify commercial hosting eligibility, disaster recovery with independent copies, incident response, live integrations and an independent security assessment. Roll back application code by promoting the prior verified web and API deployments together. Keep the additive subscription table and payment receipts intact.

## Verification record

- [Five-minute intermediate build](https://github.com/komlalabs-cell/stackwire/actions/runs/52843927097) exercised 1,000 mid-exam refreshes. This run preceded the final submission batching change.
- [Final same-runner comparison](https://github.com/komlalabs-cell/stackwire/actions/runs/52844745244) compares the pinned 1.1.0 control with the release candidate. Read the Control and Candidate steps separately. The figures are milliseconds at p50, p95, p99 and maximum. This workflow is an accelerated assessment of the API and database.
- Local checks covered 49 API tests, ESM and CommonJS helper imports, 25 synthetic school accounts on one IP, two browser tabs sharing 30 offline writes, reload recovery, a six-table restore drill, and an offline agent visit replayed to a second session. A separate 60-second local realtime check replayed 2,880 messages.
- Remaining external checks include independent storage restore, actual OTP delivery, sandbox payment settlement, independent security audit, separate hosted staging and authorized capacity testing. Treat the deployment as an evaluation environment.
