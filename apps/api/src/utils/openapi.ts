import {
  MCP_PROTOCOL_VERSION,
  OPENAPI_SPEC_VERSION,
  STACKWIRE_VERSION,
} from './release.js';

export function buildOpenApiDocument(baseUrl: string) {
  return {
    openapi: OPENAPI_SPEC_VERSION,
    info: {
      title: 'Stackwire Cloud API',
      version: STACKWIRE_VERSION,
      'x-api-version': STACKWIRE_VERSION,
      'x-mcp-protocol-version': MCP_PROTOCOL_VERSION,
      description:
        'Stackwire Cloud Backend-as-a-Service API: PostgreSQL REST, Auth (Email/Password, Email/SMS OTP, Magic Link, OAuth, Anonymous, TOTP MFA, Sessions), Safe Project SQL, Native RLS, Storage, Distributed Realtime (WS + SSE + Cursor), Backups, Monitoring, and Scoped MCP.',
    },
    servers: [{ url: baseUrl, description: 'Canonical Stackwire API origin' }],
    components: {
      securitySchemes: {
        ApiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key' },
        BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        AdminSecretAuth: { type: 'apiKey', in: 'header', name: 'x-admin-secret' },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          properties: {
            error: { type: 'string' },
            code: { type: 'string' },
          },
          required: ['error'],
        },
        AuthTokensResponse: {
          type: 'object',
          properties: {
            user: { type: 'object' },
            accessToken: { type: 'string' },
            refreshToken: { type: 'string' },
          },
        },
        OtpRequest: {
          type: 'object',
          properties: {
            email: { type: 'string', format: 'email' },
            phone: { type: 'string' },
            purpose: {
              type: 'string',
              enum: ['login', 'signup', 'verify_email', 'verify_phone', 'reset', 'change_email', 'change_phone'],
            },
          },
        },
        OtpVerifyRequest: {
          type: 'object',
          required: ['code'],
          properties: {
            email: { type: 'string', format: 'email' },
            phone: { type: 'string' },
            code: { type: 'string', pattern: '^\\d{4,8}$' },
            purpose: { type: 'string' },
          },
        },
        MfaVerifyRequest: {
          type: 'object',
          required: ['code'],
          properties: { code: { type: 'string' } },
        },
        MfaChallengeVerifyRequest: {
          type: 'object',
          required: ['mfaChallengeToken', 'code'],
          properties: {
            mfaChallengeToken: { type: 'string' },
            code: { type: 'string' },
          },
        },
        SqlRequest: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string' },
            params: { type: 'array', items: {} },
            readOnly: { type: 'boolean', default: false },
            timeoutMs: { type: 'integer', default: 5000 },
            explain: { type: 'boolean', default: false },
          },
        },
      },
    },
    paths: {
      '/v1/platform/readiness': {get:{summary:'Instance database pool and scheduler readiness',security:[{AdminSecretAuth:[]}],
        responses:{'200':{description:'Current instance metrics'},'401':{description:'Admin access required'}}}},
      '/v1/cbt/attempts/{id}': {
        parameters:[{name:'id',in:'path',required:true,schema:{type:'string',format:'uuid'}}],
        get:{summary:'Resume assigned attempt',security:[{ApiKeyAuth:[],BearerAuth:[]}],
          responses:{'200':{description:'Saved answers, revision, deadline and receipt'}}},
        put:{summary:'Save or permanently submit the full sheet',security:[{ApiKeyAuth:[],BearerAuth:[]}],
          requestBody:{required:true,content:{'application/json':{schema:{type:'object',required:['revision','answers'],
            properties:{revision:{type:'integer',minimum:0},submit:{type:'boolean'},answers:{type:'array',minItems:1,maxItems:500,items:{type:'integer',minimum:0,maximum:25,nullable:true}}}}}}},
          responses:{'200':{description:'Saved revision or final receipt'},'409':{description:'Stale, closed or submitted'}}}
      },
      '/status': {get:{summary:'Current API and PostgreSQL status',security:[],responses:{
        '200':{description:'API and database responded'},'503':{description:'Database unavailable'}}}},
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Health, version, build commit & protocol compatibility check',
          responses: { '200': { description: 'Healthy' } },
        },
      },
      '/v1/auth/signup': {
        post: {
          tags: ['Auth'],
          summary: 'Register a project user with email & password (enforces email provider toggle)',
          security: [{ ApiKeyAuth: [] }],
          responses: {
            '201': { description: 'User created', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthTokensResponse' } } } },
            '403': { description: 'Email provider disabled' },
            '409': { description: 'Email already registered' },
          },
        },
      },
      '/v1/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Authenticate with email & password (returns mfaChallengeToken when TOTP MFA is enabled)',
          security: [{ ApiKeyAuth: [] }],
          responses: {
            '200': { description: 'Authenticated or MFA challenge required' },
            '401': { description: 'Invalid credentials' },
            '403': { description: 'Provider disabled or account disabled' },
          },
        },
      },
      '/v1/auth/refresh': {
        post: {
          tags: ['Auth'],
          summary: 'Rotate refresh token and issue new access/refresh pair',
          security: [{ ApiKeyAuth: [] }],
          responses: { '200': { description: 'Tokens rotated' }, '401': { description: 'Invalid or revoked refresh token' } },
        },
      },
      '/v1/auth/logout': {
        post: {
          tags: ['Auth'],
          summary: 'Revoke active sessions for the signed-in user',
          security: [{ ApiKeyAuth: [], BearerAuth: [] }],
          responses: { '200': { description: 'Signed out' } },
        },
      },
      '/v1/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'Fetch current authenticated user profile',
          security: [{ ApiKeyAuth: [], BearerAuth: [] }],
          responses: { '200': { description: 'User profile' }, '401': { description: 'Unauthorized' } },
        },
      },
      '/v1/auth/otp/request': {
        post: {
          tags: ['Auth OTP'],
          summary: 'Request an Email, SMS or WhatsApp OTP verification challenge (enforces email_otp/sms_otp toggles)',
          security: [{ ApiKeyAuth: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/OtpRequest' } } } },
          responses: {
            '200': { description: 'OTP challenge issued' },
            '403': { description: 'Provider disabled' },
            '429': { description: 'Resend cooldown or daily limit reached' },
            '502': {description: 'Provider rejected or timed out'},
            '503': { description: 'Provider configuration required' },
          },
        },
      },
      '/v1/auth/otp/resend': {
        post: {
          tags: ['Auth OTP'],
          summary: 'Resend an Email, SMS or WhatsApp OTP challenge (supersedes prior challenge)',
          security: [{ ApiKeyAuth: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/OtpRequest' } } } },
          responses: { '200': { description: 'OTP resent' }, '403': { description: 'Provider disabled' }, '429': { description: 'Cooldown active' } },
        },
      },
      '/v1/auth/otp/verify': {
        post: {
          tags: ['Auth OTP'],
          summary: 'Verify an Email, SMS or WhatsApp OTP atomically (single-use) and establish a session',
          security: [{ ApiKeyAuth: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/OtpVerifyRequest' } } } },
          responses: {
            '200': { description: 'Verified and session issued' },
            '400': { description: 'Expired or no active challenge' },
            '401': { description: 'Invalid code' },
            '403': { description: 'Provider disabled' },
            '429': { description: 'Max attempts lockout' },
          },
        },
      },
      '/v1/auth/magic-link': {
        post: {
          tags: ['Auth'],
          summary: 'Send a single-use passwordless magic sign-in link (enforces magic_link toggle)',
          security: [{ ApiKeyAuth: [] }],
          responses: { '200': { description: 'Magic link sent' }, '403': { description: 'Magic link disabled' } },
        },
      },
      '/v1/auth/magic-link/verify': {
        post: {
          tags: ['Auth'],
          summary: 'Verify a magic link token atomically and create a session',
          security: [{ ApiKeyAuth: [] }],
          responses: { '200': { description: 'Session established' }, '401': { description: 'Invalid or expired token' } },
        },
      },
      '/v1/auth/anonymous': {
        post: {
          tags: ['Auth'],
          summary: 'Sign in as an anonymous user (enforces anonymous provider toggle)',
          security: [{ ApiKeyAuth: [] }],
          responses: { '201': { description: 'Anonymous session issued' }, '403': { description: 'Anonymous provider disabled' } },
        },
      },
      '/v1/auth/mfa/totp/enroll': {
        post: {
          tags: ['Auth MFA'],
          summary: 'Enroll TOTP MFA authenticator and generate 8 hashed recovery codes',
          security: [{ ApiKeyAuth: [], BearerAuth: [] }],
          responses: { '200': { description: 'Secret, otpauthUri, and one-time recovery codes' } },
        },
      },
      '/v1/auth/mfa/totp/verify': {
        post: {
          tags: ['Auth MFA'],
          summary: 'Verify RFC 6238 TOTP code to activate MFA on the user account',
          security: [{ ApiKeyAuth: [], BearerAuth: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/MfaVerifyRequest' } } } },
          responses: { '200': { description: 'MFA enabled' }, '401': { description: 'Invalid authenticator code' } },
        },
      },
      '/v1/auth/mfa/challenge/verify': {
        post: {
          tags: ['Auth MFA'],
          summary: 'Complete a login MFA challenge using TOTP code or single-use recovery code',
          security: [{ ApiKeyAuth: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/MfaChallengeVerifyRequest' } } } },
          responses: { '200': { description: 'MFA verified and session issued' }, '401': { description: 'Invalid token or code' } },
        },
      },
      '/v1/auth/settings': {
        get: { tags: ['Auth Admin'], summary: 'Get per-project auth, provider toggles, OTP & DLT settings', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Auth settings' } } },
        put: { tags: ['Auth Admin'], summary: 'Update per-project auth, provider toggles, OTP & DLT settings', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Updated settings' } } },
      },
      '/v1/auth/sessions': {
        get: { tags: ['Auth Admin'], summary: 'List active and revoked project sessions', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Session list' } } },
      },
      '/v1/auth/sessions/{id}': {
        delete: { tags: ['Auth Admin'], summary: 'Revoke a single session', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Revoked' } } },
      },
      '/v1/auth/sessions/revoke-all': {
        post: { tags: ['Auth Admin'], summary: 'Revoke all sessions for a user', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'All sessions revoked' } } },
      },
      '/v1/auth/logs': {
        get: { tags: ['Auth Admin'], summary: 'Read redacted project authentication audit logs', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Audit logs' } } },
      },
      '/v1/auth/otp/{id}/delivery': {
        get:{tags:['Auth Admin'],summary:'Service key only. Gateway acceptance and Twilio delivery status.',
          security:[{ApiKeyAuth:[]}],parameters:[{in:'path',name:'id',required:true,schema:{type:'string',format:'uuid'}}],
          responses:{'200':{description:'Provider reference and status'},'404':{description:'Challenge unavailable'}}}
      },
      '/v1/auth/providers/test': {
        post: { tags: ['Auth Admin'], summary: 'Test configured email or SMS delivery provider health', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Delivery result' }, '503': { description: 'Provider not configured' } } },
      },
      '/v1/tables': {
        get: { tags: ['Database'], summary: 'List project PostgreSQL tables', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Table list' } } },
        post: { tags: ['Database'], summary: 'Create project table (private by default, supports FKs)', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Table created' } } },
      },
      '/v1/tables/{table}/indexes': {
        get: { tags: ['Database'], summary: 'List indexes on a table', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Indexes' } } },
        post: { tags: ['Database'], summary: 'Create an index on a table', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Index created' } } },
      },
      '/v1/views': {
        get: { tags: ['Database'], summary: 'List PostgreSQL views in project schema', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Views' } } },
        post: { tags: ['Database'], summary: 'Create a project-scoped PostgreSQL view', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'View created' } } },
      },
      '/v1/schema/erd': {
        get: { tags: ['Database'], summary: 'Fetch visual ERD metadata (tables, columns, FKs, indexes, native RLS status)', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'ERD metadata' } } },
      },
      '/v1/schema/types': {
        get: { tags: ['Database'], summary: 'Generate TypeScript Database interface from live schema', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Generated TypeScript types' } } },
      },
      '/v1/policies/{table}': {
        get: { tags: ['RLS'], summary: 'Get table access policy and native PostgreSQL pg_policies', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Policy details' } } },
        put: { tags: ['RLS'], summary: 'Set table access policy and synchronize native PostgreSQL RLS', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Policy updated' } } },
      },
      '/v1/policies/{table}/simulate': {
        post: { tags: ['RLS'], summary: 'Simulate policy permission outcome for anon, authenticated, owner, or service', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Simulation result' } } },
      },
      '/v1/rest/{table}': {
        get: { tags: ['REST'], summary: 'Query rows (filters: eq/neq/gt/gte/lt/lte/like/ilike/is/in, order, limit, offset, count, include)', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Rows' } } },
        post: { tags: ['REST'], summary: 'Insert or upsert rows (?on_conflict=..., supports x-idempotency-key)', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Inserted' } } },
        patch: { tags: ['REST'], summary: 'Update rows (auto updated_at, supports x-expected-updated-at conflict check)', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Updated' }, '409': { description: 'Version conflict' } } },
        delete: { tags: ['REST'], summary: 'Delete matching rows', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Deleted' } } },
      },
      '/v1/sql': {
        post: {
          tags: ['SQL'],
          summary: 'Execute safe project-scoped SQL with strict schema isolation, timeout, and optional read-only/explain mode',
          security: [{ ApiKeyAuth: [] }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/SqlRequest' } } } },
          responses: { '200': { description: 'Query results' }, '403': { description: 'Cross-schema or platform access blocked' } },
        },
      },
      '/v1/sql/saved': {
        get: { tags: ['SQL'], summary: 'List saved SQL queries', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Saved queries' } } },
        post: { tags: ['SQL'], summary: 'Save a SQL query', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Query saved' } } },
      },
      '/v1/sql/history': {
        get: { tags: ['SQL'], summary: 'List recent SQL query executions', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Query history' } } },
      },
      '/v1/storage/buckets': {
        get: { tags: ['Storage'], summary: 'List storage buckets', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Buckets' } } },
        post: { tags: ['Storage'], summary: 'Create storage bucket (private by default)', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Bucket created' } } },
      },
      '/v1/storage/buckets/{bucket}/upload': {
        post: { tags: ['Storage'], summary: 'Upload an object to a storage bucket', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Uploaded' } } },
      },
      '/v1/storage/buckets/{bucket}/sign': {
        post: { tags: ['Storage'], summary: 'Generate a signed download URL for a private object', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Signed URL' } } },
      },
      '/v1/realtime/publish': {
        post: { tags: ['Realtime'], summary: 'Publish a persisted realtime event with monotonic cursor', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Published' } } },
      },
      '/v1/realtime/messages': {
        get: { tags: ['Realtime'], summary: 'Fetch realtime history or replay missed events (?after=<cursor>)', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Messages & nextCursor' } } },
      },
      '/v1/realtime/stream': {
        get: { tags: ['Realtime'], summary: 'Server-Sent Events (SSE) distributed stream with heartbeat & Last-Event-ID recovery', responses: { '200': { description: 'text/event-stream' } } },
      },
      '/v1/realtime/presence': {
        get: { tags: ['Realtime'], summary: 'Get active channel presence state', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Presence list' } } },
        post: { tags: ['Realtime'], summary: 'Update client presence / typing indicator', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Presence updated' } } },
      },
      '/v1/logs/stats': {
        get: { tags: ['Monitoring'], summary: 'Project telemetry: P50/P95/P99 latency, error rate, active users, OTP & storage usage', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Monitoring stats' } } },
      },
      '/v1/ai/tokens': {
        get: { tags: ['AI & MCP'], summary: 'List scoped AI/MCP tokens (defaults to read_only)', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'Token list' } } },
        post: { tags: ['AI & MCP'], summary: 'Create a scoped project AI/MCP token without exposing service_role key', security: [{ ApiKeyAuth: [] }], responses: { '201': { description: 'Created token (shown once)' } } },
      },
      '/v1/mcp': {
        post: { tags: ['AI & MCP'], summary: 'JSON-RPC 2.0 MCP Server endpoint (supports scoped AI tokens & service keys)', security: [{ ApiKeyAuth: [] }], responses: { '200': { description: 'JSON-RPC response' } } },
      },
      '/v1/mcp/manifest': {
        get: { tags: ['AI & MCP'], summary: 'Machine-readable MCP discovery manifest for AI coding assistants', responses: { '200': { description: 'MCP manifest' } } },
      },
    },
  };
}

