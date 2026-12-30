import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/client.js';
import { assertValidIdentifier, projectSchemaName, quoteIdent } from '../utils/identifiers.js';

export type AccessRule = 'public' | 'authenticated' | 'owner' | 'service_only';

export interface TablePolicy {
  selectRule: AccessRule;
  insertRule: AccessRule;
  updateRule: AccessRule;
  deleteRule: AccessRule;
  ownerColumn: string;
}

const ruleEnum = z.enum(['public', 'authenticated', 'owner', 'service_only']);

const updatePolicySchema = z.object({
  selectRule: ruleEnum.default('public'),
  insertRule: ruleEnum.default('public'),
  updateRule: ruleEnum.default('public'),
  deleteRule: ruleEnum.default('public'),
  ownerColumn: z.string().min(1).max(63).default('user_id'),
});

const simulateSchema = z.object({
  action: z.enum(['select', 'insert', 'update', 'delete']),
  actorRole: z.enum(['anon', 'authenticated', 'owner', 'service']),
});

function buildPgRlsExpr(rule: AccessRule, ownerColIdent: string): string {
  switch (rule) {
    case 'public':
      return 'TRUE';
    case 'authenticated':
      return `(current_setting('stackwire.role', true) IN ('service', 'authenticated'))`;
    case 'owner':
      return `(current_setting('stackwire.role', true) = 'service' OR (${ownerColIdent}::text = current_setting('stackwire.user_id', true)))`;
    case 'service_only':
      return `(current_setting('stackwire.role', true) = 'service')`;
  }
}

export async function syncNativePostgresRls(
  db: DbClient,
  projectId: string,
  table: string,
  policy: TablePolicy
): Promise<{ applied: boolean; error?: string }> {
  const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');
  const tableIdent = quoteIdent(table, 'table name');
  const ownerIdent = quoteIdent(policy.ownerColumn, 'owner column');
  const fqn = `${schemaIdent}.${tableIdent}`;

  try {
    // Check if the owner column exists before referencing it in an owner policy
    const colRes = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`,
      [projectSchemaName(projectId), table]
    );
    const hasOwnerCol = colRes.rows.some((r) => r.column_name === policy.ownerColumn);

    const resolveExpr = (rule: AccessRule) =>
      rule === 'owner' && !hasOwnerCol
        ? `(current_setting('stackwire.role', true) = 'service')`
        : buildPgRlsExpr(rule, ownerIdent);

    await db.exec(`ALTER TABLE ${fqn} ENABLE ROW LEVEL SECURITY;`);
    for (const op of ['select', 'insert', 'update', 'delete'] as const) {
      await db.exec(`DROP POLICY IF EXISTS stackwire_${op}_policy ON ${fqn};`);
    }

    await db.exec(
      `CREATE POLICY stackwire_select_policy ON ${fqn} FOR SELECT USING (${resolveExpr(policy.selectRule)});`
    );
    await db.exec(
      `CREATE POLICY stackwire_insert_policy ON ${fqn} FOR INSERT WITH CHECK (${resolveExpr(policy.insertRule)});`
    );
    await db.exec(
      `CREATE POLICY stackwire_update_policy ON ${fqn} FOR UPDATE USING (${resolveExpr(policy.updateRule)}) WITH CHECK (${resolveExpr(policy.updateRule)});`
    );
    await db.exec(
      `CREATE POLICY stackwire_delete_policy ON ${fqn} FOR DELETE USING (${resolveExpr(policy.deleteRule)});`
    );
    return { applied: true };
  } catch (err: any) {
    return { applied: false, error: err?.message ?? 'Failed to sync native RLS' };
  }
}

export async function getTablePolicy(
  db: DbClient,
  projectId: string,
  tableName: string
): Promise<TablePolicy> {
  const res = await db.query<{
    select_rule: AccessRule;
    insert_rule: AccessRule;
    update_rule: AccessRule;
    delete_rule: AccessRule;
    owner_column: string;
  }>(
    `SELECT select_rule, insert_rule, update_rule, delete_rule, owner_column
     FROM _msb_policies
     WHERE project_id = $1 AND table_name = $2
     LIMIT 1`,
    [projectId, tableName]
  );

  if (!res.rows[0]) {
    return {
      selectRule: 'service_only',
      insertRule: 'service_only',
      updateRule: 'service_only',
      deleteRule: 'service_only',
      ownerColumn: 'user_id',
    };
  }

  const r = res.rows[0];
  return {
    selectRule: r.select_rule,
    insertRule: r.insert_rule,
    updateRule: r.update_rule,
    deleteRule: r.delete_rule,
    ownerColumn: r.owner_column,
  };
}

export function registerPolicyRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireServiceKey: (req: any, rep: any) => Promise<unknown>
) {
  app.get(
    '/v1/policies',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      const res = await db.query<{
        table_name: string;
        select_rule: AccessRule;
        insert_rule: AccessRule;
        update_rule: AccessRule;
        delete_rule: AccessRule;
        owner_column: string;
      }>(
        `SELECT table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column
         FROM _msb_policies
         WHERE project_id = $1
         ORDER BY table_name ASC`,
        [request.project!.id]
      );
      return reply.send({
        policies: res.rows.map((r) => ({
          table: r.table_name,
          selectRule: r.select_rule,
          insertRule: r.insert_rule,
          updateRule: r.update_rule,
          deleteRule: r.delete_rule,
          ownerColumn: r.owner_column,
        })),
      });
    }
  );

  app.get(
    '/v1/policies/:table',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      const policy = await getTablePolicy(db, request.project!.id, table);
      const pgPolicies = await db
        .query<{ policyname: string; cmd: string; qual: string | null; with_check: string | null }>(
          `SELECT policyname, cmd, qual, with_check
           FROM pg_policies
           WHERE schemaname = $1 AND tablename = $2`,
          [projectSchemaName(request.project!.id), table]
        )
        .catch(() => ({ rows: [] }));
      return reply.send({ table, policy, nativePostgresPolicies: pgPolicies.rows });
    }
  );

  app.put(
    '/v1/policies/:table',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      const parsed = updatePolicySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      try {
        assertValidIdentifier(table, 'table name');
        assertValidIdentifier(parsed.data.ownerColumn, 'owner column');
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const id = randomUUID();
      const d = parsed.data;
      await db.query(
        `INSERT INTO _msb_policies
          (id, project_id, table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (project_id, table_name)
         DO UPDATE SET
           select_rule = EXCLUDED.select_rule,
           insert_rule = EXCLUDED.insert_rule,
           update_rule = EXCLUDED.update_rule,
           delete_rule = EXCLUDED.delete_rule,
           owner_column = EXCLUDED.owner_column`,
        [id, request.project!.id, table, d.selectRule, d.insertRule, d.updateRule, d.deleteRule, d.ownerColumn]
      );

      const nativeRls = await syncNativePostgresRls(db, request.project!.id, table, d);
      return reply.send({ table, policy: d, nativeRls });
    }
  );

  // Policy Simulation & Permission Preview
  app.post(
    '/v1/policies/:table/simulate',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      const parsed = simulateSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'action and actorRole required' });
      }
      const policy = await getTablePolicy(db, request.project!.id, table);
      const ruleMap: Record<string, AccessRule> = {
        select: policy.selectRule,
        insert: policy.insertRule,
        update: policy.updateRule,
        delete: policy.deleteRule,
      };
      const rule = ruleMap[parsed.data.action];
      const actor = parsed.data.actorRole;
      let allowed = false;
      let reason = '';
      if (actor === 'service') {
        allowed = true;
        reason = 'Service key bypasses row-level restrictions.';
      } else if (rule === 'public') {
        allowed = true;
        reason = `Action "${parsed.data.action}" is public.`;
      } else if (rule === 'authenticated') {
        allowed = actor === 'authenticated' || actor === 'owner';
        reason = allowed ? 'Authenticated user permitted.' : 'Anonymous caller denied.';
      } else if (rule === 'owner') {
        allowed = actor === 'owner';
        reason = allowed
          ? `Permitted for rows matching ${policy.ownerColumn} = current_user.`
          : `Denied: requires row ownership on "${policy.ownerColumn}".`;
      } else {
        allowed = false;
        reason = 'Denied: restricted to service_only.';
      }
      return reply.send({ table, action: parsed.data.action, actorRole: actor, rule, allowed, reason });
    }
  );
}

