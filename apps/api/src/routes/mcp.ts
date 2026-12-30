import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/client.js';
import type { ProjectRecord } from '../types.js';
import { generateApiKey } from '../utils/crypto.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';
import { applyBlueprintToProject, BLUEPRINTS } from '../utils/blueprints.js';
import { buildOpenApiDocument } from '../utils/openapi.js';
import {
  getCanonicalApiUrl,
  MCP_MANIFEST_SCHEMA_VERSION,
  MCP_PROTOCOL_VERSION,
  OPENAPI_SPEC_VERSION,
  STACKWIRE_VERSION,
} from '../utils/release.js';

export type AiScope =
  | 'schema_only'
  | 'read_only'
  | 'db_design'
  | 'dev_access'
  | 'migrations'
  | 'storage'
  | 'auth'
  | 'deployment';

const AI_SCOPES: AiScope[] = [
  'schema_only',
  'read_only',
  'db_design',
  'dev_access',
  'migrations',
  'storage',
  'auth',
  'deployment',
];

const TOOL_REQUIRED_SCOPE: Record<string, AiScope> = {
  list_tables: 'read_only',
  query_rows: 'read_only',
  list_buckets: 'read_only',
  list_blueprints: 'read_only',
  inspect_schema_erd: 'read_only',
  generate_typescript_types: 'read_only',
  read_redacted_logs: 'read_only',
  check_deployment_health: 'read_only',
  create_table: 'db_design',
  set_table_policy: 'db_design',
  apply_blueprint: 'migrations',
  run_sql: 'migrations',
  create_bucket: 'storage',
  deploy_function: 'deployment',
};

const MCP_TOOLS = [
  {
    name: 'list_projects',
    description: 'List all projects in Stackwire Cloud (platform admin only).',
    scope: 'admin',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_project',
    description: 'Create a new isolated project with anon & service API keys (platform admin only).',
    scope: 'admin',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, slug: { type: 'string' }, planTier: { type: 'string' } },
      required: ['name'],
    },
  },
  {
    name: 'list_tables',
    description: 'List all tables in a project.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'inspect_schema_erd',
    description: 'Inspect project schema, columns, foreign key relationships, indexes, and native RLS status.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'generate_typescript_types',
    description: 'Generate TypeScript Database interface definitions from the live project schema.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'read_redacted_logs',
    description: 'Read redacted project API logs and latency telemetry.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'check_deployment_health',
    description: 'Check Stackwire API version, build commit, and database connectivity.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_table',
    description: 'Create a PostgreSQL table in a project schema. New tables default to service-only access.',
    scope: 'db_design',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        name: { type: 'string' },
        access: { type: 'string', enum: ['private', 'public'] },
        columns: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, type: { type: 'string' }, nullable: { type: 'boolean' } },
          },
        },
      },
      required: ['projectId', 'name', 'columns'],
    },
  },
  {
    name: 'set_table_policy',
    description: 'Configure access rules (public, authenticated, owner, service_only) and native Postgres RLS on a table.',
    scope: 'db_design',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        table: { type: 'string' },
        selectRule: { type: 'string' },
        insertRule: { type: 'string' },
        updateRule: { type: 'string' },
        deleteRule: { type: 'string' },
        ownerColumn: { type: 'string' },
      },
      required: ['projectId', 'table'],
    },
  },
  {
    name: 'query_rows',
    description: 'Read rows from a project table.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, table: { type: 'string' }, limit: { type: 'number' } }, required: ['projectId', 'table'] },
  },
  {
    name: 'run_sql',
    description: 'Execute a safe project-scoped PostgreSQL query inside a project schema.',
    scope: 'migrations',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, query: { type: 'string' }, readOnly: { type: 'boolean' } }, required: ['projectId', 'query'] },
  },
  {
    name: 'list_buckets',
    description: 'List storage buckets in a project.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'] },
  },
  {
    name: 'create_bucket',
    description: 'Create a storage bucket in a project (private by default).',
    scope: 'storage',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, name: { type: 'string' }, isPublic: { type: 'boolean' } }, required: ['projectId', 'name'] },
  },
  {
    name: 'deploy_function',
    description: 'Deploy a serverless JavaScript function inside a project.',
    scope: 'deployment',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, slug: { type: 'string' }, code: { type: 'string' }, description: { type: 'string' } }, required: ['projectId', 'slug', 'code'] },
  },
  {
    name: 'update_storefront',
    description: 'Edit storefront brand name, hero text, menus, or UPI/PayID settings (platform admin only).',
    scope: 'admin',
    inputSchema: { type: 'object', properties: { brandName: { type: 'string' }, heroTitle: { type: 'string' }, heroSubtitle: { type: 'string' }, menuItems: { type: 'array', items: { type: 'string' } } } },
  },
  {
    name: 'list_blueprints',
    description: 'List one-click backend blueprints with their tables and policies.',
    scope: 'read_only',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'apply_blueprint',
    description: 'Apply a one-click backend blueprint to a project, creating all Postgres tables and safe RLS policies automatically.',
    scope: 'migrations',
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' }, slug: { type: 'string' } }, required: ['projectId', 'slug'] },
  },
];

export function registerMcpAndOpenApiRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireAdminSecret: (req: any, rep: any) => Promise<unknown>,
  requireServiceKey?: (req: any, rep: any) => Promise<unknown>
) {
  const llmsText = (baseUrl: string) => `# Stackwire Cloud — AI Coder Integration Guide (/llms.txt)
Version: ${STACKWIRE_VERSION}
Base URL: ${baseUrl}

## SDK Installation (@stackwire/js)
# Option 1 (when published to npm): npm install @stackwire/js
# Option 2 (verified tarball / workspace install): npm install ./stackwire-js-${STACKWIRE_VERSION}.tgz

## Quickstart (@stackwire/js)
import { createClient } from '@stackwire/js';
const stackwire = createClient('${baseUrl}', '<PROJECT_ANON_KEY>', {
  compatibility: 'supabase',
});

// Auth (Email/Password, OTP, Magic Link, Anonymous, MFA)
await stackwire.auth.signUp({ email, password });
await stackwire.auth.signInWithPassword({ email, password });
await stackwire.auth.signInWithOtp({ email });
await stackwire.auth.verifyOtp({ email, code: '123456' });

// Database CRUD (awaited directly OR with .execute())
const { data, error } = await stackwire.from('students').select('*').eq('active', true);
await stackwire.from('students').insert({ name: 'Asha' });

// Offline-First Sync
await stackwire.offline.enable();
await stackwire.offline.sync();

// Storage (Private by default) & Realtime (SSE + WS + Cursor)
await stackwire.storage.from('documents').upload('notes.pdf', base64String, 'application/pdf');
await stackwire.realtime.publish('room_1', 'chat', { text: 'Hello' });

## Scoped MCP Server (Antigravity, Gemini, Cursor, Claude Code, Codex, ChatGPT)
Endpoint: POST ${baseUrl}/v1/mcp
Auth Header: x-api-key: <SCOPED_AI_TOKEN> (default scope: read_only; create via POST /v1/ai/tokens)

## OpenAPI ${OPENAPI_SPEC_VERSION}
Spec URL: ${baseUrl}/v1/openapi.json
Discovery Manifest: ${baseUrl}/v1/mcp/manifest
`;

  app.get('/llms.txt', async (request, reply) => {
    const baseUrl = getCanonicalApiUrl(request);
    return reply.header('Content-Type', 'text/plain; charset=utf-8').send(llmsText(baseUrl));
  });

  app.get('/v1/llms.txt', async (request, reply) => {
    const baseUrl = getCanonicalApiUrl(request);
    return reply.header('Content-Type', 'text/plain; charset=utf-8').send(llmsText(baseUrl));
  });

  app.get('/v1/openapi.json', async (request, reply) => {
    const baseUrl = getCanonicalApiUrl(request);
    return reply.send(buildOpenApiDocument(baseUrl));
  });

  // ---- Scoped AI / MCP Token Management (defaults to read_only) ----
  if (requireServiceKey) {
    app.get('/v1/ai/tokens', { preHandler: requireServiceKey }, async (request, reply) => {
      const res = await db.query(
        `SELECT id, name, token_prefix, scopes, revoked_at, last_used_at, created_at
         FROM _msb_ai_tokens WHERE project_id = $1 ORDER BY created_at DESC`,
        [request.project!.id]
      );
      return reply.send({ tokens: res.rows });
    });

    app.post('/v1/ai/tokens', { preHandler: requireServiceKey }, async (request, reply) => {
      const parsed = z
        .object({
          name: z.string().trim().min(1).max(80),
          scopes: z.array(z.enum(AI_SCOPES as [AiScope, ...AiScope[]])).min(1).default(['read_only']),
        })
        .safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'name and valid scopes required', allowedScopes: AI_SCOPES });
      }
      const rawToken = `sw_ai_${randomBytes(24).toString('base64url')}`;
      const tokenHash = createHash('sha256').update(rawToken).digest('hex');
      const tokenPrefix = rawToken.slice(0, 14);
      const id = randomUUID();
      await db.query(
        `INSERT INTO _msb_ai_tokens (id, project_id, name, token_hash, token_prefix, scopes)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [id, request.project!.id, parsed.data.name, tokenHash, tokenPrefix, JSON.stringify(parsed.data.scopes)]
      );
      return reply.code(201).send({
        token: { id, name: parsed.data.name, tokenPrefix, scopes: parsed.data.scopes },
        secret: rawToken,
      });
    });

    app.delete('/v1/ai/tokens/:id', { preHandler: requireServiceKey }, async (request, reply) => {
      const { id } = request.params as { id: string };
      await db.query(
        `UPDATE _msb_ai_tokens SET revoked_at = NOW() WHERE id = $1 AND project_id = $2`,
        [id, request.project!.id]
      );
      return reply.send({ revoked: id });
    });
  }

  app.post('/v1/mcp', async (request, reply) => {
    let scopedProjectId: string | null = null;
    let grantedScopes: Set<string> | null = null;
    const apiKey =
      (request.headers['x-api-key'] as string | undefined) ??
      (request.headers['apikey'] as string | undefined);

    if (apiKey?.startsWith('sw_ai_')) {
      const tokenHash = createHash('sha256').update(apiKey.trim()).digest('hex');
      const tRes = await db.query<{ id: string; project_id: string; scopes: string[]; revoked_at: string | null }>(
        `SELECT id, project_id, scopes, revoked_at FROM _msb_ai_tokens WHERE token_hash = $1 LIMIT 1`,
        [tokenHash]
      );
      const tok = tRes.rows[0];
      if (!tok || tok.revoked_at) {
        return reply.code(401).send({ error: 'Invalid or revoked AI token' });
      }
      scopedProjectId = tok.project_id;
      grantedScopes = new Set(Array.isArray(tok.scopes) ? tok.scopes : ['read_only']);
      await db.query(`UPDATE _msb_ai_tokens SET last_used_at = NOW() WHERE id = $1`, [tok.id]).catch(() => {});
    } else if (apiKey?.startsWith('msb_service_')) {
      const pRes = await db.query<{ id: string }>(
        `SELECT id FROM _msb_projects WHERE service_key = $1 LIMIT 1`,
        [apiKey.trim()]
      );
      if (!pRes.rows[0]) {
        return reply.code(401).send({ error: 'Invalid project service_role API key' });
      }
      scopedProjectId = pRes.rows[0].id;
    } else {
      await requireAdminSecret(request, reply);
      if (reply.sent) return;
    }

    const body = request.body as {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, any>;
    };

    const id = body?.id ?? null;

    if (body?.method === 'initialize') {
      return reply.send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          serverInfo: { name: 'stackwire-mcp', version: STACKWIRE_VERSION },
          capabilities: { tools: {} },
        },
      });
    }

    if (body?.method === 'tools/list') {
      return reply.send({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
    }

    if (body?.method === 'tools/call') {
      const toolName = body.params?.name as string;
      const args = (body.params?.arguments ?? {}) as Record<string, any>;
      if (scopedProjectId) {
        if (['list_projects', 'create_project', 'update_storefront'].includes(toolName)) {
          return reply.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: `Tool "${toolName}" requires platform admin secret` },
          });
        }
        if (grantedScopes) {
          const requiredScope = TOOL_REQUIRED_SCOPE[toolName] ?? 'dev_access';
          const allowed =
            (grantedScopes.has('schema_only') && ['list_tables','inspect_schema_erd','generate_typescript_types','list_blueprints'].includes(toolName)) ||
            grantedScopes.has(requiredScope) ||
            (requiredScope !== 'deployment' && grantedScopes.has('dev_access'));
          if (!allowed) {
            return reply.send({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32603,
                message: `AI token lacks required scope "${requiredScope}" for tool "${toolName}"`,
              },
            });
          }
        }
        args.projectId = scopedProjectId;
      }

      try {
        let data: unknown;
        switch (toolName) {
          case 'list_projects': {
            const res = await db.query<ProjectRecord>(
              `SELECT id, name, slug, anon_key, service_key, plan_tier, never_pauses, created_at FROM _msb_projects ORDER BY created_at DESC`
            );
            data = res.rows;
            break;
          }
          case 'create_project': {
            const projId = randomUUID();
            const slug =
              args.slug ??
              `${String(args.name)
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '')}-${projId.slice(0, 6)}`;
            const anonKey = generateApiKey('msb_anon');
            const serviceKey = generateApiKey('msb_service');
            const res = await db.query<ProjectRecord>(
              `INSERT INTO _msb_projects (id, name, slug, anon_key, service_key, plan_tier, never_pauses)
               VALUES ($1, $2, $3, $4, $5, $6, TRUE)
               RETURNING id, name, slug, anon_key, service_key, plan_tier, never_pauses, created_at`,
              [projId, args.name, slug, anonKey, serviceKey, args.planTier ?? 'free']
            );
            await db.exec(
              `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(projectSchemaName(projId), 'schema')}`
            );
            data = res.rows[0];
            break;
          }
          case 'list_tables': {
            const res = await db.query(
              `SELECT id, name, schema_def, created_at FROM _msb_tables WHERE project_id = $1`,
              [args.projectId]
            );
            data = res.rows;
            break;
          }
          case 'create_table':
          case 'run_sql': {
            const ownerKey = scopedProjectId ? apiKey!.trim() : (await db.query<{ service_key: string }>(
              `SELECT service_key FROM _msb_projects WHERE id = $1`, [args.projectId]
            )).rows[0]?.service_key;
            if (!ownerKey) throw new Error('Project not found');
            const createTable = toolName === 'create_table';
            const response = await app.inject({
              method: 'POST', url: createTable ? '/v1/tables' : '/v1/sql',
              headers: { 'x-api-key': ownerKey },
              payload: createTable ? { name: args.name, columns: args.columns, access: args.access } : { query: args.query },
            });
            const result = response.json();
            if (response.statusCode >= 400) throw new Error(result.error ?? 'Project operation failed');
            data = createTable ? result.table : result;
            break;
          }
          case 'set_table_policy': {
            const pid = randomUUID();
            await db.query(
              `INSERT INTO _msb_policies (id, project_id, table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
               ON CONFLICT (project_id, table_name)
               DO UPDATE SET select_rule = EXCLUDED.select_rule, insert_rule = EXCLUDED.insert_rule, update_rule = EXCLUDED.update_rule, delete_rule = EXCLUDED.delete_rule, owner_column = EXCLUDED.owner_column`,
              [
                pid,
                args.projectId,
                args.table,
                args.selectRule ?? 'public',
                args.insertRule ?? 'public',
                args.updateRule ?? 'public',
                args.deleteRule ?? 'public',
                args.ownerColumn ?? 'user_id',
              ]
            );
            data = { table: args.table, updated: true };
            break;
          }
          case 'query_rows': {
            const schemaIdent = quoteIdent(projectSchemaName(String(args.projectId)), 'schema');
            const tableIdent = quoteIdent(String(args.table), 'table name');
            const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 500);
            const res = await db.query(
              `SELECT * FROM ${schemaIdent}.${tableIdent} LIMIT ${limit}`
            );
            data = res.rows;
            break;
          }
          case 'list_buckets': {
            const res = await db.query(
              `SELECT id, name, is_public, created_at FROM _msb_buckets WHERE project_id = $1`,
              [args.projectId]
            );
            data = res.rows;
            break;
          }
          case 'create_bucket': {
            const bid = randomUUID();
            const res = await db.query(
              `INSERT INTO _msb_buckets (id, project_id, name, is_public) VALUES ($1, $2, $3, $4) RETURNING *`,
              [bid, args.projectId, args.name, Boolean(args.isPublic)]
            );
            data = res.rows[0];
            break;
          }
          case 'deploy_function': {
            const fid = randomUUID();
            const res = await db.query(
              `INSERT INTO _msb_functions (id, project_id, slug, description, code, is_active)
               VALUES ($1, $2, $3, $4, $5, TRUE)
               ON CONFLICT (project_id, slug) DO UPDATE SET code = EXCLUDED.code, description = EXCLUDED.description
               RETURNING id, slug, description, is_active`,
              [fid, args.projectId, args.slug, args.description ?? '', args.code]
            );
            data = res.rows[0];
            break;
          }
          case 'update_storefront': {
            await db.query(
              `UPDATE _msb_site_settings
               SET brand_name = COALESCE($1, brand_name),
                   hero_title = COALESCE($2, hero_title),
                   hero_subtitle = COALESCE($3, hero_subtitle),
                   menu_items = COALESCE($4::jsonb, menu_items)
               WHERE id = 1`,
              [
                args.brandName ?? null,
                args.heroTitle ?? null,
                args.heroSubtitle ?? null,
                args.menuItems ? JSON.stringify(args.menuItems) : null,
              ]
            );
            data = { updated: true };
            break;
          }
          case 'list_blueprints': {
            data = BLUEPRINTS.map((b) => ({
              slug: b.slug,
              name: b.name,
              description: b.description,
              tables: b.tables.map((t) => t.name),
            }));
            break;
          }
          case 'apply_blueprint': {
            const targetProjectId = String(args.projectId ?? '');
            const slug = String(args.slug ?? '');
            if (!targetProjectId || !slug) {
              throw new Error('projectId and slug are required');
            }
            const applied = await applyBlueprintToProject(db, targetProjectId, slug);
            if (!applied) {
              throw new Error(`Unknown blueprint "${slug}". Valid values: ${BLUEPRINTS.map((b) => b.slug).join(', ')}`);
            }
            data = applied;
            break;
          }
          case 'inspect_schema_erd':
          case 'generate_typescript_types':
          case 'read_redacted_logs': {
            const targetProjectId = String(args.projectId ?? scopedProjectId ?? '');
            const ownerKey = (await db.query<{ service_key: string }>(
              `SELECT service_key FROM _msb_projects WHERE id = $1`, [targetProjectId]
            )).rows[0]?.service_key;
            if (!ownerKey) throw new Error('Project not found');
            const targetUrl =
              toolName === 'inspect_schema_erd'
                ? '/v1/schema/erd'
                : toolName === 'generate_typescript_types'
                ? '/v1/schema/types'
                : '/v1/logs/stats';
            const resp = await app.inject({ method: 'GET', url: targetUrl, headers: { 'x-api-key': ownerKey } });
            data = resp.json();
            break;
          }
          case 'check_deployment_health': {
            const resp = await app.inject({ method: 'GET', url: '/health' });
            data = resp.json();
            break;
          }
          default:
            return reply.send({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Unknown MCP tool: ${toolName}` },
            });
        }

        return reply.send({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
        });
      } catch (err: any) {
        return reply.send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err?.message ?? 'Tool execution failed' }],
          },
        });
      }
    }

    return reply.send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${body?.method}` },
    });
  });

  // Universal AI Plugin Manifest (ChatGPT / Codex / Agent Loaders)
  app.get('/.well-known/ai-plugin.json', async (request, reply) => {
    const baseUrl = getCanonicalApiUrl(request);
    return reply.send({
      schema_version: 'v1',
      api_version: STACKWIRE_VERSION,
      name_for_human: 'Stackwire Cloud',
      name_for_model: 'stackwire',
      description_for_human:
        'Create and manage Postgres tables, native RLS policies, Auth/OTP/MFA, Storage, Distributed Realtime, and one-click blueprints.',
      description_for_model:
        'Use Stackwire Cloud APIs or scoped MCP server to inspect schemas, run safe project SQL, manage row access policies, store files, manage auth users, and apply one-click blueprints.',
      auth: {
        type: 'service_http',
        authorization_type: 'custom',
        custom_auth_header: 'x-api-key',
      },
      api: {
        type: 'openapi',
        url: `${baseUrl}/v1/openapi.json`,
        is_user_authenticated: false,
      },
      logo_url: `${baseUrl}/favicon.ico`,
      contact_email: 'support@stackwire.cloud',
      legal_info_url: baseUrl,
    });
  });

  // Machine-readable MCP Discovery Manifest (Antigravity, Cursor, Claude, Codex, Gemini)
  app.get('/v1/mcp/manifest', async (request, reply) => {
    const baseUrl = getCanonicalApiUrl(request);
    return reply.send({
      name: 'stackwire',
      version: STACKWIRE_VERSION,
      manifestSchemaVersion: MCP_MANIFEST_SCHEMA_VERSION,
      mcpProtocolVersion: MCP_PROTOCOL_VERSION,
      openApiSpecVersion: OPENAPI_SPEC_VERSION,
      defaultScope: 'read_only',
      availableScopes: AI_SCOPES,
      mcpUrl: `${baseUrl}/v1/mcp`,
      openApiUrl: `${baseUrl}/v1/openapi.json`,
      aiPluginUrl: `${baseUrl}/.well-known/ai-plugin.json`,
      llmsTxtUrl: `${baseUrl}/llms.txt`,
      authHeader: 'x-api-key',
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope })),
      configs: {
        antigravity: {
          mcpServers: {
            stackwire: { url: `${baseUrl}/v1/mcp`, headers: { 'x-api-key': '<SCOPED_AI_TOKEN>' } },
          },
        },
        cursor: {
          mcpServers: {
            stackwire: { url: `${baseUrl}/v1/mcp`, headers: { 'x-api-key': '<SCOPED_AI_TOKEN>' } },
          },
        },
        claudeCode: {
          mcpServers: {
            stackwire: { url: `${baseUrl}/v1/mcp`, headers: { 'x-api-key': '<SCOPED_AI_TOKEN>' } },
          },
        },
        gemini: {
          mcpServers: {
            stackwire: { url: `${baseUrl}/v1/mcp`, headers: { 'x-api-key': '<SCOPED_AI_TOKEN>' } },
          },
        },
        codex: {
          command: 'curl',
          notes: `Read ${baseUrl}/llms.txt and call ${baseUrl}/v1/mcp with header x-api-key: <SCOPED_AI_TOKEN>`,
        },
      },
    });
  });
}

