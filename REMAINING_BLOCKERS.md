# Stackwire Cloud — Remaining External Blockers (Before v1.0.0)

Stackwire is verified at **v0.9.5**. Commercial **v1.0.0** sign-off requires resolving the following external dependencies that cannot be completed from this local environment without external account credentials:

1. **Public npm Registry Publication (`@stackwire/js`)**:
   - The package is built, packed (`stackwire-js-0.9.5.tgz`, 20.6 kB), and verified in an isolated sample app (both ESM and CJS).
   - Publishing to the public npm registry requires an authenticated npm account with ownership of the `@stackwire` scope (`npm login` + `npm publish --access public`).
2. **External Auth Provider Credentials**:
   - Server-side provider toggles, callback URL generation, and honest `503 configuration_required` responses are implemented and tested.
   - Live end-to-end delivery for production SMTP, SMS (Twilio/DLT), and OAuth (Google, GitHub, Apple, Microsoft) requires configuring real provider credentials in Vercel/production environment variables.
3. **Vercel CLI / Direct Deployment Control**:
   - `vercel` CLI is not installed on this workstation; deployments depend on the existing GitHub-to-Vercel integration picking up the push to `komlalabs-cell/stackwire` (`main`).
