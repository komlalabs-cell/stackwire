# @stackwire/js

Official TypeScript/JavaScript SDK for **Stackwire Cloud** — PostgreSQL REST, Nested Joins, Auth (Email/Password, Google OAuth, 1-Device Lock), Storage, Reactive Live Sync, Edge Functions, and WebRTC Calls.

## Install

```bash
npm install @stackwire/js
```

## Quickstart

```ts
import { createClient } from '@stackwire/js';

const db = createClient('https://api-six-nu-86.vercel.app', 'msb_anon_...');

// Query with nested relational joins
const { data } = await db.from('courses').select('*').include('lessons').execute();

// Reactive live sync (WebSocket + automatic HTTP fallback)
const unsubscribe = db.from('messages').order('created_at', false).subscribe((rows) => {
  console.log('Live rows:', rows);
});
```

## Listings and private messages

New tables created through Studio, the REST API, or MCP start private. For a classifieds table, configure its read rule as public and its write rules as owner-only with a `user_id` column.

Create a private room on your server with a service-key client. Give the returned channel to the authorized participants through your application. Each user's app needs to sign in before sending or fetching messages.

```ts
const room = await server.realtime.createPrivateRoom([sellerId, buyerId]);
// On a signed-in participant's client, after receiving the channel from the app server:
await client.realtime.publish(room.channel, 'message', { text: 'Is the listing still available?' });
const { messages } = await client.realtime.fetchMessages(room.channel);
```

Private rooms use authenticated HTTP history, which the application can poll. The `channel()` WebSocket helper is for public broadcasts.

Storage uploads require a signed-in user or service key. Users can manage their own files. Existing files without an owner are managed with the service key, and previously issued signed links need to be regenerated.

## Publish to npm

```bash
npm run build
npm publish --access public
```
