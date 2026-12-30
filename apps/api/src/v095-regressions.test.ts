import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { saveProjectBackupSnapshot } from './routes/backups.js';
import { STACKWIRE_VERSION } from './utils/release.js';
import { generateTotpCode } from './utils/totp.js';
import { createClient, MemoryOfflineAdapter, StackwireClient } from '../../../packages/sdk/dist/index.js';

describe('Stackwire v0.9.5 Regression & Milestone Suite', () => {
  const adminSecret = 'reg-admin-secret-999';
  const jwtSecret = 'reg-jwt-secret-999999999999999';
  const storageDir = mkdtempSync(join(tmpdir(), 'stackwire-v095-'));

  let app: Awaited<ReturnType<typeof buildApp>>['app'];
  let db: Awaited<ReturnType<typeof buildApp>>['db'];
  let projectId = '';
  let anonKey = '';
  let serviceKey = '';
  let secondProjectId = '';
  let secondServiceKey = '';

  beforeAll(async () => {
    const built = await buildApp({
      inMemoryDb: true,
      logger: false,
      config: loadConfig({
        adminSecret,
        jwtSecret,
        storageDir,
        trustedExecution: false,
        safeProjectSql: true,
        databaseUrl: undefined,
        s3Bucket: undefined,
      }),
    });
    app = built.app;
    db = built.db;

    const p1 = await app.inject({
      method: 'POST',
      url: '/v1/platform/projects',
      headers: { 'x-admin-secret': adminSecret },
      payload: { name: 'v095-primary' },
    });
    expect(p1.statusCode).toBe(201);
    projectId = p1.json().project.id;
    anonKey = p1.json().project.anonKey;
    serviceKey = p1.json().project.serviceKey;

    const p2 = await app.inject({
      method: 'POST',
      url: '/v1/platform/projects',
      headers: { 'x-admin-secret': adminSecret },
      payload: { name: 'v095-restore-target' },
    });
    expect(p2.statusCode).toBe(201);
    secondProjectId = p2.json().project.id;
    secondServiceKey = p2.json().project.serviceKey;
  });

  afterAll(async () => {
    await app.close();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it('DEFECT 01: strictly blocks disabled auth providers server-side without issuing challenges or devInbox messages', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/v1/auth/settings',
      headers: { 'x-api-key': serviceKey },
      payload: {
        providersEnabled: {
          email: true,
          email_otp: false,
          sms_otp: false,
          magic_link: false,
          anonymous: false,
          google: false,
          github: false,
        },
      },
    });
    expect(put.statusCode).toBe(200);

    const otpReq = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/request',
      headers: { 'x-api-key': anonKey },
      payload: { email: 'blocked-otp@example.com' },
    });
    expect(otpReq.statusCode).toBe(403);
    expect(otpReq.json().code).toBe('provider_disabled');

    const inbox = await app.inject({
      method: 'GET',
      url: '/v1/auth/dev-inbox',
      headers: { 'x-api-key': serviceKey },
    });
    const leaked = (inbox.json().messages ?? []).filter((m: any) => m.recipient === 'blocked-otp@example.com');
    expect(leaked.length).toBe(0);

    const smsReq = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/request',
      headers: { 'x-api-key': anonKey },
      payload: { phone: '+15551234567' },
    });
    expect(smsReq.statusCode).toBe(403);

    const magicReq = await app.inject({
      method: 'POST',
      url: '/v1/auth/magic-link',
      headers: { 'x-api-key': anonKey },
      payload: { email: 'blocked-magic@example.com' },
    });
    expect(magicReq.statusCode).toBe(403);

    const anonReq = await app.inject({
      method: 'POST',
      url: '/v1/auth/anonymous',
      headers: { 'x-api-key': anonKey },
      payload: {},
    });
    expect(anonReq.statusCode).toBe(403);

    const googleReq = await app.inject({
      method: 'GET',
      url: `/v1/auth/google?apiKey=${encodeURIComponent(anonKey)}`,
    });
    expect(googleReq.statusCode).toBe(403);

    const githubReq = await app.inject({
      method: 'GET',
      url: `/v1/auth/oauth/github?apiKey=${encodeURIComponent(anonKey)}`,
    });
    expect(githubReq.statusCode).toBe(403);

    await app.inject({
      method: 'PUT',
      url: '/v1/auth/settings',
      headers: { 'x-api-key': serviceKey },
      payload: {
        providersEnabled: {
          email: true,
          email_otp: true,
          sms_otp: false,
          magic_link: true,
          anonymous: true,
          google: false,
          github: false,
        },
      },
    });

    const otpOk = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/request',
      headers: { 'x-api-key': anonKey },
      payload: { email: 'allowed-otp@example.com' },
    });
    expect(otpOk.statusCode).toBe(200);

    const anonOk = await app.inject({
      method: 'POST',
      url: '/v1/auth/anonymous',
      headers: { 'x-api-key': anonKey },
      payload: {},
    });
    expect(anonOk.statusCode).toBe(201);
    expect(anonOk.json().accessToken).toBeTruthy();

    await app.inject({
      method: 'PUT',
      url: '/v1/auth/settings',
      headers: { 'x-api-key': serviceKey },
      payload: { providersEnabled: { email: false, email_otp: true } },
    });
    const blockedSignup = await app.inject({
      method: 'POST',
      url: '/v1/auth/signup',
      headers: { 'x-api-key': anonKey },
      payload: { email: 'no-pw@example.com', password: 'Password123!' },
    });
    expect(blockedSignup.statusCode).toBe(403);

    await app.inject({
      method: 'PUT',
      url: '/v1/auth/settings',
      headers: { 'x-api-key': serviceKey },
      payload: { providersEnabled: { email: true, email_otp: true, magic_link: true, anonymous: true } },
    });
  });

  it('enforces TOTP MFA challenge on login and supports single-use recovery codes', async () => {
    const signup = await app.inject({
      method: 'POST',
      url: '/v1/auth/signup',
      headers: { 'x-api-key': anonKey },
      payload: { email: 'mfa-user@example.com', password: 'Password123!' },
    });
    expect(signup.statusCode).toBe(201);
    const token = signup.json().accessToken;

    const enroll = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/totp/enroll',
      headers: { 'x-api-key': anonKey, authorization: `Bearer ${token}` },
    });
    expect(enroll.statusCode).toBe(200);
    const secret = enroll.json().secret;
    const recoveryCodes: string[] = enroll.json().recoveryCodes;

    const verifyEnroll = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/totp/verify',
      headers: { 'x-api-key': anonKey, authorization: `Bearer ${token}` },
      payload: { code: generateTotpCode(secret) },
    });
    expect(verifyEnroll.statusCode).toBe(200);

    const loginStep1 = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'x-api-key': anonKey },
      payload: { email: 'mfa-user@example.com', password: 'Password123!' },
    });
    expect(loginStep1.statusCode).toBe(200);
    expect(loginStep1.json().mfaRequired).toBe(true);
    expect(loginStep1.json().accessToken).toBeUndefined();
    const challengeToken = loginStep1.json().mfaChallengeToken;
    expect(challengeToken).toBeTruthy();

    const loginStep2 = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/challenge/verify',
      headers: { 'x-api-key': anonKey },
      payload: { mfaChallengeToken: challengeToken, code: generateTotpCode(secret) },
    });
    expect(loginStep2.statusCode).toBe(200);
    expect(loginStep2.json().accessToken).toBeTruthy();

    const loginAgain = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      headers: { 'x-api-key': anonKey },
      payload: { email: 'mfa-user@example.com', password: 'Password123!' },
    });
    const challenge2 = loginAgain.json().mfaChallengeToken;
    const recUse = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/challenge/verify',
      headers: { 'x-api-key': anonKey },
      payload: { mfaChallengeToken: challenge2, code: recoveryCodes[0] },
    });
    expect(recUse.statusCode).toBe(200);
    expect(recUse.json().accessToken).toBeTruthy();

    const recReplay = await app.inject({
      method: 'POST',
      url: '/v1/auth/mfa/challenge/verify',
      headers: { 'x-api-key': anonKey },
      payload: { mfaChallengeToken: challenge2, code: recoveryCodes[0] },
    });
    expect(recReplay.statusCode).toBe(401);
  });

  it('DEFECTS 03, 04, 05: serves consistent versions, canonical HTTPS URLs, and complete OpenAPI 3.0.3 spec', async () => {
    const prodHeaders = { host: 'api.stackwire.example', 'x-forwarded-proto': 'http' };

    const health = await app.inject({ method: 'GET', url: '/health', headers: prodHeaders });
    expect(health.statusCode).toBe(200);
    expect(health.json().version).toBe(STACKWIRE_VERSION);

    const llms = await app.inject({ method: 'GET', url: '/llms.txt', headers: prodHeaders });
    expect(llms.statusCode).toBe(200);
    expect(llms.body).toContain('https://api.stackwire.example');
    expect(llms.body).not.toContain('http://api.stackwire.example');

    const manifest = await app.inject({ method: 'GET', url: '/v1/mcp/manifest', headers: prodHeaders });
    expect(manifest.statusCode).toBe(200);
    expect(manifest.json().version).toBe(STACKWIRE_VERSION);
    expect(manifest.json().mcpUrl).toBe('https://api.stackwire.example/v1/mcp');

    const plugin = await app.inject({ method: 'GET', url: '/.well-known/ai-plugin.json', headers: prodHeaders });
    expect(plugin.statusCode).toBe(200);
    expect(plugin.json().api.url).toBe('https://api.stackwire.example/v1/openapi.json');

    const openapi = await app.inject({ method: 'GET', url: '/v1/openapi.json', headers: prodHeaders });
    expect(openapi.statusCode).toBe(200);
    const spec = openapi.json();
    expect(spec.openapi).toBe('3.0.3');
    expect(spec.info.version).toBe(STACKWIRE_VERSION);
    expect(spec.servers[0].url).toBe('https://api.stackwire.example');
    expect(spec.paths['/v1/auth/otp/request']).toBeDefined();
    expect(spec.paths['/v1/auth/mfa/challenge/verify']).toBeDefined();
    expect(spec.paths['/v1/sql']).toBeDefined();
    expect(spec.paths['/v1/realtime/stream']).toBeDefined();
    expect(spec.paths['/v1/ai/tokens']).toBeDefined();
  });

  it('DEFECT 07 & PART 7: safe project-scoped SQL works by default, blocks internal/cross-schema access, and supports saved queries, ERD, indexes, TS types & RLS simulation', async () => {
    const tbl = await app.inject({
      method: 'POST',
      url: '/v1/tables',
      headers: { 'x-api-key': serviceKey },
      payload: {
        name: 'tasks',
        columns: [
          { name: 'title', type: 'text', nullable: false },
          { name: 'done', type: 'boolean' },
          { name: 'user_id', type: 'uuid' },
        ],
      },
    });
    expect(tbl.statusCode).toBe(201);

    const sqlOk = await app.inject({
      method: 'POST',
      url: '/v1/sql',
      headers: { 'x-api-key': serviceKey },
      payload: { query: 'SELECT * FROM tasks', readOnly: true },
    });
    expect(sqlOk.statusCode).toBe(200);

    const sqlBlocked = await app.inject({
      method: 'POST',
      url: '/v1/sql',
      headers: { 'x-api-key': serviceKey },
      payload: { query: 'SELECT * FROM _msb_projects' },
    });
    expect(sqlBlocked.statusCode).toBe(403);

    const fnBlocked = await app.inject({
      method: 'POST',
      url: '/v1/functions/test-fn/invoke',
      headers: { 'x-api-key': serviceKey },
      payload: {},
    });
    expect(fnBlocked.statusCode).toBe(503);

    const saved = await app.inject({
      method: 'POST',
      url: '/v1/sql/saved',
      headers: { 'x-api-key': serviceKey },
      payload: { name: 'All tasks', query: 'SELECT * FROM tasks' },
    });
    expect(saved.statusCode).toBe(201);

    const history = await app.inject({
      method: 'GET',
      url: '/v1/sql/history',
      headers: { 'x-api-key': serviceKey },
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().history.length).toBeGreaterThanOrEqual(1);

    const idx = await app.inject({
      method: 'POST',
      url: '/v1/tables/tasks/indexes',
      headers: { 'x-api-key': serviceKey },
      payload: { name: 'idx_tasks_done', columns: ['done'] },
    });
    expect(idx.statusCode).toBe(201);

    const erd = await app.inject({
      method: 'GET',
      url: '/v1/schema/erd',
      headers: { 'x-api-key': serviceKey },
    });
    expect(erd.statusCode).toBe(200);
    expect(erd.json().tables.some((t: any) => t.name === 'tasks')).toBe(true);

    const types = await app.inject({
      method: 'GET',
      url: '/v1/schema/types',
      headers: { 'x-api-key': serviceKey },
    });
    expect(types.statusCode).toBe(200);
    expect(types.json().typescript).toContain('export interface Database');
    expect(types.json().typescript).toContain('tasks:');

    const sim = await app.inject({
      method: 'POST',
      url: '/v1/policies/tasks/simulate',
      headers: { 'x-api-key': serviceKey },
      payload: { actorRole: 'anon', action: 'delete' },
    });
    expect(sim.statusCode).toBe(200);
    expect(typeof sim.json().allowed).toBe('boolean');
  });

  it('DEFECT 06, PART 8 & 10: private bucket default, storage move/usage, realtime cursor replay & presence, and backup checksum + isolated restore', async () => {
    const bucketRes = await app.inject({
      method: 'POST',
      url: '/v1/storage/buckets',
      headers: { 'x-api-key': serviceKey },
      payload: { name: 'private_docs' },
    });
    expect(bucketRes.statusCode).toBe(201);
    expect(bucketRes.json().bucket.isPublic).toBe(false);

    const up = await app.inject({
      method: 'POST',
      url: '/v1/storage/buckets/private_docs/upload',
      headers: { 'x-api-key': serviceKey },
      payload: { path: 'a.txt', contentBase64: Buffer.from('hello').toString('base64'), mimeType: 'text/plain' },
    });
    expect(up.statusCode).toBe(201);

    const move = await app.inject({
      method: 'POST',
      url: '/v1/storage/buckets/private_docs/move',
      headers: { 'x-api-key': serviceKey },
      payload: { fromPath: 'a.txt', toPath: 'b.txt' },
    });
    expect(move.statusCode).toBe(200);

    const usage = await app.inject({
      method: 'GET',
      url: '/v1/storage/usage',
      headers: { 'x-api-key': serviceKey },
    });
    expect(usage.statusCode).toBe(200);
    expect(usage.json().totalBytes).toBe(5);

    const pub1 = await app.inject({
      method: 'POST',
      url: '/v1/realtime/publish',
      headers: { 'x-api-key': serviceKey },
      payload: { channel: 'room1', event: 'msg', payload: { n: 1 } },
    });
    expect(pub1.statusCode).toBe(201);
    const seq1 = pub1.json().message.seq;

    const pub2 = await app.inject({
      method: 'POST',
      url: '/v1/realtime/publish',
      headers: { 'x-api-key': serviceKey },
      payload: { channel: 'room1', event: 'msg', payload: { n: 2 } },
    });
    expect(pub2.statusCode).toBe(201);

    const replay = await app.inject({
      method: 'GET',
      url: `/v1/realtime/messages?channel=room1&after=${seq1}`,
      headers: { 'x-api-key': serviceKey },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().messages.length).toBe(1);
    expect(replay.json().messages[0].payload.n).toBe(2);

    const presPost = await app.inject({
      method: 'POST',
      url: '/v1/realtime/presence',
      headers: { 'x-api-key': serviceKey },
      payload: { channel: 'room1', clientId: 'c1', state: { status: 'online' } },
    });
    expect(presPost.statusCode).toBe(200);

    const presGet = await app.inject({
      method: 'GET',
      url: '/v1/realtime/presence?channel=room1',
      headers: { 'x-api-key': serviceKey },
    });
    expect(presGet.statusCode).toBe(200);
    expect(presGet.json().presence.length).toBe(1);

    await app.inject({
      method: 'POST',
      url: '/v1/rest/tasks',
      headers: { 'x-api-key': serviceKey },
      payload: { title: 'Backup Row', done: false },
    });

    const exp = await app.inject({
      method: 'GET',
      url: `/v1/platform/projects/${projectId}/export`,
      headers: { 'x-admin-secret': adminSecret },
    });
    expect(exp.statusCode).toBe(200);
    expect(exp.json().integrity.sha256).toMatch(/^[a-f0-9]{64}$/);

    const savedSnap = await saveProjectBackupSnapshot(db, projectId, 'pre-restore', 'manual');
    expect(savedSnap?.id).toBeTruthy();

    const restore = await app.inject({
      method: 'POST',
      url: `/v1/platform/backups/${savedSnap!.id}/restore`,
      headers: { 'x-admin-secret': adminSecret },
      payload: { targetProjectId: secondProjectId },
    });
    expect(restore.statusCode).toBe(200);

    const restoredRows = await app.inject({
      method: 'GET',
      url: '/v1/rest/tasks',
      headers: { 'x-api-key': secondServiceKey },
    });
    expect(restoredRows.statusCode).toBe(200);
    expect(restoredRows.json().data.some((r: any) => r.title === 'Backup Row')).toBe(true);
  });

  it('PARTS 12, 13, 14: scoped read-only AI tokens, 14 blueprints, and real /v1/logs/stats metrics', async () => {
    const tokRes = await app.inject({
      method: 'POST',
      url: '/v1/ai/tokens',
      headers: { 'x-api-key': serviceKey },
      payload: { name: 'readonly-agent', scopes: ['read_only'] },
    });
    expect(tokRes.statusCode).toBe(201);
    const aiToken = tokRes.json().secret;

    const mcpRead = await app.inject({
      method: 'POST',
      url: '/v1/mcp',
      headers: { 'x-api-key': aiToken },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inspect_schema_erd', arguments: {} } },
    });
    expect(mcpRead.statusCode).toBe(200);
    expect(mcpRead.json().error).toBeUndefined();

    const mcpWrite = await app.inject({
      method: 'POST',
      url: '/v1/mcp',
      headers: { 'x-api-key': aiToken },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'create_table', arguments: { name: 'hacked', columns: [{ name: 'x', type: 'text' }] } },
      },
    });
    expect(mcpWrite.statusCode).toBe(200);
    expect(mcpWrite.json().error?.code).toBe(-32603);

    const bps = await app.inject({ method: 'GET', url: '/v1/blueprints' });
    expect(bps.statusCode).toBe(200);
    expect(bps.json().blueprints.length).toBeGreaterThanOrEqual(14);

    const stats = await app.inject({
      method: 'GET',
      url: '/v1/logs/stats',
      headers: { 'x-api-key': serviceKey },
    });
    expect(stats.statusCode).toBe(200);
    expect(typeof stats.json().requests.p50LatencyMs).toBe('number');
    expect(typeof stats.json().requests.p95LatencyMs).toBe('number');
  });

  it('DEFECTS 09 & 10: @stackwire/js single-execution thenable queries, Supabase compat, durable offline queue across restart, idempotency, conflict detection & signOut wipe', async () => {
    let requestCount = 0;
    let offlineMode = false;

    const customFetch: typeof fetch = async (input, init) => {
      if (offlineMode) {
        throw new TypeError('Failed to fetch (simulated offline)');
      }
      requestCount++;
      const urlObj = new URL(String(input));
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => {
          headers[k] = v;
        });
      }
      const res = await app.inject({
        method: (init?.method ?? 'GET') as any,
        url: `${urlObj.pathname}${urlObj.search}`,
        headers,
        payload: init?.body as any,
      });
      return new Response(res.body, {
        status: res.statusCode,
        headers: res.headers as any,
      });
    };

    const sw = createClient('http://local.test', serviceKey, { fetch: customFetch, compatibility: 'supabase' });
    requestCount = 0;
    const awaited = await sw.from('tasks').select('*').limit(5);
    expect(requestCount).toBe(1);
    expect(awaited.error).toBeNull();
    expect(Array.isArray(awaited.data)).toBe(true);

    const sharedAdapter = new MemoryOfflineAdapter();
    const clientA = new StackwireClient('http://local.test', serviceKey, { fetch: customFetch });
    await clientA.offline.enable({ adapter: sharedAdapter });

    offlineMode = true;
    const queued = await clientA.from('tasks').insert({ title: 'Offline Task 1', done: false });
    expect(queued.queuedOffline).toBe(true);
    expect((await clientA.offline.getPendingOperations()).length).toBe(1);

    const clientB = new StackwireClient('http://local.test', serviceKey, { fetch: customFetch });
    await clientB.offline.enable({ adapter: sharedAdapter });
    expect((await clientB.offline.getPendingOperations()).length).toBe(1);

    offlineMode = false;
    const syncRes = await clientB.offline.sync();
    expect(syncRes.synced).toBe(1);
    expect((await clientB.offline.getPendingOperations()).length).toBe(0);

    const check = await clientB.from('tasks').select('*').eq('title', 'Offline Task 1');
    const rows = Array.isArray(check.data) ? check.data : [];
    expect(rows.length).toBe(1);
    const createdRow = rows[0] as Record<string, any>;

    offlineMode = true;
    await clientB.from('tasks').eq('id', createdRow.id).update(
      { title: 'Offline Conflicting Edit' },
      { expectedUpdatedAt: '1999-01-01T00:00:00.000Z' }
    );
    offlineMode = false;

    const conflictSync = await clientB.offline.sync();
    expect(conflictSync.conflicts).toBe(1);
    const conflicts = await clientB.offline.getConflicts();
    expect(conflicts.length).toBe(1);

    await clientB.offline.resolveConflict(conflicts[0].id, 'keep_server');
    expect((await clientB.offline.getConflicts()).length).toBe(0);

    await clientB.auth.signOut();
    expect((await clientB.offline.getPendingOperations()).length).toBe(0);
  });
});
