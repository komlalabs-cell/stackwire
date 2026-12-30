# `@stackwire/js`

Official TypeScript / JavaScript SDK for **Stackwire Cloud** — PostgreSQL REST, Auth (Email/Password, Email/SMS OTP, Magic Link, Anonymous, TOTP MFA), Private-by-Default Storage, Distributed Realtime (WebSocket + SSE + Cursor Replay), and Durable Offline-First Sync.

## Installation

### Option 1 — Local / Verified Tarball (Available Immediately)
Until the `@stackwire` npm scope is published to the public npm registry, install from the verified tarball built with `npm pack` inside `packages/sdk`:

```bash
npm install ./stackwire-js-0.9.5.tgz
```

### Option 2 — Public npm Registry (Once `@stackwire` Org Publish Auth is Configured)
```bash
npm install @stackwire/js
```

## Quickstart (Supabase-Compatible Mode)

```ts
import { createClient } from '@stackwire/js';

const stackwire = createClient('https://stackwire-api.vercel.app', '<PROJECT_ANON_KEY>', {
  compatibility: 'supabase',
});

// Direct awaited query (no .execute() required; .execute() also remains supported)
const { data, error } = await stackwire
  .from('students')
  .select('*')
  .eq('active', true)
  .order('created_at', { ascending: false })
  .range(0, 19);

// Auth + OTP + MFA
await stackwire.auth.signInWithOtp({ email: 'user@example.com' });
await stackwire.auth.verifyOtp({ email: 'user@example.com', code: '123456' });

// Offline-First Sync (IndexedDB in browsers/PWAs/Capacitor)
await stackwire.offline.enable();
await stackwire.from('field_visits').insert({ site_name: 'Booth 14' });
const status = stackwire.offline.getStatus();
await stackwire.offline.sync();

// Distributed Realtime (SSE + automatic cursor polling fallback)
const unsubscribe = stackwire.realtime.subscribe('room_1', (msg) => {
  console.log('Live event:', msg);
});
```
