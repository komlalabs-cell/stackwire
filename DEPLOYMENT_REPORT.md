# Stackwire Cloud — Deployment Report (v0.9.5)

- **Target Release**: `0.9.5`
- **Repository**: `komlalabs-cell/stackwire` (`main`)
- **Frontend Project**: `stackwire-web.vercel.app` (Next.js 15.5.29 — local production build verified PASS)
- **API Project**: `stackwire-api.vercel.app` (Fastify + TypeScript — local build & 24/24 tests verified PASS)
- **CI Workflow**: `.github/workflows/ci.yml` added for automated `build:sdk`, `build:api`, `build:web`, `test:api`, and `npm pack --dry-run`.

## Deployment Verification Status
- **GitHub Push**: Executed from isolated workspace `stackwire-work` to `origin main` (see final report for exact commit SHA and remote verification result).
- **Vercel Auto-Deploy**: Vercel CLI is not installed on this workstation (`vercel` not on PATH); Vercel production deployments are triggered automatically via GitHub integration when `main` receives the push, and live `/health` + frontend verification are checked immediately after push.
