import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbClient, DbConnection } from '../db/client.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';
import { checkTableQuota } from '../utils/quotas.js';

const COLUMN_TYPE_MAP = {
  text: 'TEXT',
  integer: 'INTEGER',
  bigint: 'BIGINT',
  numeric: 'NUMERIC',
  boolean: 'BOOLEAN',
  timestamp: 'TIMESTAMPTZ',
  timestamptz: 'TIMESTAMPTZ',
  jsonb: 'JSONB',
  uuid: 'UUID',
} as const;

const columnSchema = z.object({
  name: z.string().min(1).max(63),
  type: z.enum([
    'text',
    'integer',
    'bigint',
    'numeric',
    'boolean',
    'timestamp',
    'timestamptz',
    'jsonb',
    'uuid',
  ]),
  nullable: z.boolean().optional().default(true),
  unique: z.boolean().optional().default(false),
  references: z
    .object({
      table: z.string().min(1).max(63),
      column: z.string().min(1).max(63).optional().default('id'),
      onDelete: z.enum(['CASCADE', 'SET NULL', 'RESTRICT']).optional().default('CASCADE'),
    })
    .optional(),
});

const createTableSchema = z.object({
  name: z.string().min(1).max(63),
  columns: z.array(columnSchema).min(1).max(100),
  access: z.enum(['private', 'public']).default('private'),
});
const classifiedsColumns = createTableSchema.shape.columns.parse([
  { name: 'title', type: 'text', nullable: false },
  { name: 'description', type: 'text' },
  { name: 'category', type: 'text', nullable: false },
  { name: 'price', type: 'numeric' },
  { name: 'photo_url', type: 'text' },
  { name: 'user_id', type: 'uuid', nullable: false },
]);
const classifiedsTable = 'classified_listings';

async function recordTable(tx: DbConnection, projectId: string, table: string,
  columns: z.infer<typeof createTableSchema>['columns'], read: string, write: string) {
  const tableId = randomUUID();
  await tx.query(
    `INSERT INTO _msb_tables (id, project_id, name, schema_def) VALUES ($1, $2, $3, $4::jsonb)`,
    [tableId, projectId, table, JSON.stringify(columns)]
  );
  await tx.query(
    `INSERT INTO _msb_policies (id, project_id, table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column)
     VALUES ($1, $2, $3, $4, $5, $5, $5, 'user_id')
     ON CONFLICT (project_id, table_name) DO UPDATE SET
       select_rule = $4, insert_rule = $5, update_rule = $5, delete_rule = $5, owner_column = 'user_id'`,
    [randomUUID(), projectId, table, read, write]
  );
  return tableId;
}

function columnDefinition(column: z.infer<typeof columnSchema>, schemaIdent: string) {
  const name = quoteIdent(column.name, 'column name');
  const nullable = column.nullable ? '' : ' NOT NULL';
  const unique = column.unique ? ' UNIQUE' : '';
  const reference = column.references;
  let foreignKey = '';
  if (reference) {
    const table = quoteIdent(reference.table, 'referenced table');
    const field = quoteIdent(reference.column, 'referenced column');
    foreignKey = ` REFERENCES ${schemaIdent}.${table}(${field}) ON DELETE ${reference.onDelete}`;
  }
  return `${name} ${COLUMN_TYPE_MAP[column.type]}${nullable}${unique}${foreignKey}`;
}

export function registerTableRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireServiceKey: (req: any, rep: any) => Promise<unknown>
) {
  app.post('/v1/templates/classifieds', { preHandler: requireServiceKey }, async (request, reply) => {
    const project = request.project!;
    const schema = quoteIdent(projectSchemaName(project.id), 'schema');
    try {
      const result = await db.transaction(async (tx) => {
        await tx.query('SELECT id FROM _msb_projects WHERE id = $1 FOR UPDATE', [project.id]);
        const installed = await tx.query('SELECT 1 FROM _msb_project_templates WHERE project_id = $1 AND template = $2',
          [project.id, 'classifieds']);
        if (installed.rows.length) return { reused: true };
        const quota = await checkTableQuota(tx, project.id, project.plan_tier);
        if (quota) return { quota };
        const columns = classifiedsColumns.map((column) => columnDefinition(column, schema));
        await tx.exec(`CREATE TABLE ${schema}.${classifiedsTable} (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          ${columns.join(', ')}, CHECK (price >= 0)
        )`);
        await tx.exec(`CREATE INDEX ON ${schema}.${classifiedsTable} (category, created_at DESC)`);
        await recordTable(tx, project.id, classifiedsTable, classifiedsColumns, 'public', 'owner');
        await tx.query('INSERT INTO _msb_project_templates (project_id, template) VALUES ($1, $2)',
          [project.id, 'classifieds']);
        return { reused: false };
      });
      if (result.quota) return reply.code(402).send({ error: result.quota });
      return reply.code(result.reused ? 200 : 201).send({ table: classifiedsTable, reused: result.reused });
    } catch (error: any) {
      if (error?.code === '42P07' || error?.code === '23505') {
        return reply.code(409).send({ error: `A table named ${classifiedsTable} already exists. Its data was preserved.` });
      }
      throw error;
    }
  });

  app.post(
    '/v1/tables',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      const parsed = createTableSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
      }

      const projectId = request.project!.id;
      const quotaErr = await checkTableQuota(db, projectId, request.project!.plan_tier);
      if (quotaErr) {
        return reply.code(402).send({ error: quotaErr });
      }
      const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');

      let tableIdent: string;
      const colDefs: string[] = [];
      const seenCols = new Set<string>();

      try {
        tableIdent = quoteIdent(parsed.data.name, 'table name');

        // Always include id, created_at, updated_at unless user explicitly defines them
        for (const col of parsed.data.columns) {
          if (seenCols.has(col.name)) {
            return reply.code(400).send({ error: `Duplicate column "${col.name}"` });
          }
          seenCols.add(col.name);

          colDefs.push(columnDefinition(col, schemaIdent));
        }
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const systemCols: string[] = [];
      if (!seenCols.has('id')) {
        systemCols.push(`"id" UUID PRIMARY KEY DEFAULT gen_random_uuid()`);
      }
      if (!seenCols.has('created_at')) {
        systemCols.push(`"created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
      }
      if (!seenCols.has('updated_at')) {
        systemCols.push(`"updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
      }

      const fullCols = [...systemCols, ...colDefs].join(',\n  ');
      const ddl = `CREATE TABLE ${schemaIdent}.${tableIdent} (\n  ${fullCols}\n);`;

      try {
        const tableId = await db.transaction(async (tx) => {
          await tx.query('SELECT id FROM _msb_projects WHERE id = $1 FOR UPDATE', [projectId]);
          await tx.exec(ddl);
          const rule = parsed.data.access === 'private' ? 'service_only' : 'public';
          return recordTable(tx, projectId, parsed.data.name, parsed.data.columns, rule, rule);
        });
        return reply.code(201).send({
          table: {
            id: tableId,
            name: parsed.data.name,
            columns: parsed.data.columns,
          },
        });
      } catch (err: any) {
        if (err?.code === '42P07' || err?.code === '23505') {
          return reply.code(409).send({ error: `Table "${parsed.data.name}" already exists` });
        }
        if (['42P01', '42703', '42804', '42830'].includes(err?.code)) {
          return reply.code(400).send({ error: err.message });
        }
        throw err;
      }
    }
  );

  app.patch('/v1/tables/:table/columns', { preHandler: requireServiceKey }, async (request, reply) => {
    const parsed = createTableSchema.pick({ columns: true }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid columns' });

    const { table } = request.params as { table: string };
    const projectId = request.project!.id;
    const schema = quoteIdent(projectSchemaName(projectId), 'schema');
    let ddl: string;
    try {
      const name = quoteIdent(table, 'table name');
      const additions = parsed.data.columns.map((column) => `ADD COLUMN ${columnDefinition(column, schema)}`);
      ddl = `ALTER TABLE ${schema}.${name} ${additions.join(', ')}`;
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }

    try {
      const updated = await db.transaction(async (tx) => {
        const result = await tx.query<{ id: string }>(
          `UPDATE _msb_tables SET schema_def = schema_def::jsonb || $3::jsonb
           WHERE project_id = $1 AND name = $2 RETURNING id`,
          [projectId, table, JSON.stringify(parsed.data.columns)]
        );
        if (!result.rows.length) return false;
        await tx.exec(ddl);
        return true;
      });
      if (!updated) return reply.code(404).send({ error: `Table "${table}" not found` });
      return reply.send({ added: parsed.data.columns });
    } catch (error: any) {
      if (error?.code === '42701') return reply.code(409).send({ error: 'A column with that name already exists' });
      if (error?.code === '23502') return reply.code(400).send({ error: 'Add the column as nullable before filling existing rows' });
      if (['42P01', '42703', '42804', '42830'].includes(error?.code)) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get(
    '/v1/tables',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      const res = await db.query<{
        id: string;
        name: string;
        schema_def: unknown;
        created_at: string;
      }>(
        `SELECT id, name, schema_def, created_at
         FROM _msb_tables
         WHERE project_id = $1
         ORDER BY created_at ASC`,
        [request.project!.id]
      );
      return reply.send({
        tables: res.rows.map((r) => ({
          id: r.id,
          name: r.name,
          columns: r.schema_def,
          createdAt: r.created_at,
        })),
      });
    }
  );

  app.delete(
    '/v1/tables/:table',
    { preHandler: requireServiceKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      let tableIdent: string;
      try {
        tableIdent = quoteIdent(table, 'table name');
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const projectId = request.project!.id;
      const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');

      const deleted = await db.transaction(async (tx) => {
        const existing = await tx.query(
          `DELETE FROM _msb_tables WHERE project_id = $1 AND name = $2 RETURNING id`,
          [projectId, table]
        );
        if (!existing.rows.length) return false;
        await tx.exec(`DROP TABLE IF EXISTS ${schemaIdent}.${tableIdent}`);
        if (table === classifiedsTable) {
          await tx.query('DELETE FROM _msb_project_templates WHERE project_id = $1 AND template = $2', [projectId, 'classifieds']);
        }
        await tx.query(`DELETE FROM _msb_policies WHERE project_id = $1 AND table_name = $2`, [projectId, table]);
        return true;
      });
      if (!deleted) {
        return reply.code(404).send({ error: `Table "${table}" not found` });
      }

      return reply.send({ deleted: table });
    }
  );

  // ---- Database Indexes ----
  app.get('/v1/tables/:table/indexes', { preHandler: requireServiceKey }, async (request, reply) => {
    const { table } = request.params as { table: string };
    const schemaName = projectSchemaName(request.project!.id);
    const res = await db.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname ASC`,
      [schemaName, table]
    );
    return reply.send({ table, indexes: res.rows });
  });

  app.post('/v1/tables/:table/indexes', { preHandler: requireServiceKey }, async (request, reply) => {
    const { table } = request.params as { table: string };
    const parsed = z
      .object({
        name: z.string().min(1).max(63).optional(),
        columns: z.array(z.string().min(1).max(63)).min(1).max(8),
        unique: z.boolean().optional().default(false),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'columns array required' });

    const schemaIdent = quoteIdent(projectSchemaName(request.project!.id), 'schema');
    const tableIdent = quoteIdent(table, 'table name');
    const colIdents = parsed.data.columns.map((c) => quoteIdent(c, 'column name'));
    const idxName = parsed.data.name ?? `idx_${table}_${parsed.data.columns.join('_')}`.slice(0, 60);
    const idxIdent = quoteIdent(idxName, 'index name');
    await db.exec(
      `CREATE ${parsed.data.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${idxIdent} ON ${schemaIdent}.${tableIdent} (${colIdents.join(', ')})`
    );
    return reply.code(201).send({ index: { name: idxName, table, columns: parsed.data.columns, unique: parsed.data.unique } });
  });

  // ---- Database Views ----
  app.get('/v1/views', { preHandler: requireServiceKey }, async (request, reply) => {
    const schemaName = projectSchemaName(request.project!.id);
    const res = await db.query(
      `SELECT table_name AS name, view_definition AS definition
       FROM information_schema.views
       WHERE table_schema = $1
       ORDER BY table_name ASC`,
      [schemaName]
    );
    return reply.send({ views: res.rows });
  });

  app.post('/v1/views', { preHandler: requireServiceKey }, async (request, reply) => {
    const parsed = z
      .object({ name: z.string().min(1).max(63), query: z.string().min(6).max(10000) })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'View name and SELECT query required' });
    if (!/^\s*select\b/i.test(parsed.data.query) || /_msb_|proj_/i.test(parsed.data.query)) {
      return reply.code(403).send({ error: 'Views must be SELECT queries within the current project schema' });
    }
    const schemaIdent = quoteIdent(projectSchemaName(request.project!.id), 'schema');
    const viewIdent = quoteIdent(parsed.data.name, 'view name');
    await db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL search_path TO ${schemaIdent}`);
      await tx.exec(`CREATE OR REPLACE VIEW ${schemaIdent}.${viewIdent} AS ${parsed.data.query}`);
    });
    return reply.code(201).send({ view: { name: parsed.data.name } });
  });

  // ---- Visual ERD Metadata (Tables, Columns, Foreign Keys, Indexes, RLS) ----
  app.get('/v1/schema/erd', { preHandler: requireServiceKey }, async (request, reply) => {
    const schemaName = projectSchemaName(request.project!.id);
    const [tablesRes, colsRes, fksRes, idxRes, rlsRes] = await Promise.all([
      db.query<{ name: string; schema_def: unknown }>(`SELECT name, schema_def FROM _msb_tables WHERE project_id = $1 ORDER BY name ASC`, [request.project!.id]),
      db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
        `SELECT table_name, column_name, data_type, is_nullable
         FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position`,
        [schemaName]
      ),
      db.query<{ source_table: string; source_column: string; target_table: string; target_column: string }>(
        `SELECT kcu.table_name AS source_table, kcu.column_name AS source_column,
                ccu.table_name AS target_table, ccu.column_name AS target_column
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
         WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1`,
        [schemaName]
      ),
      db.query<{ tablename: string; indexname: string }>(
        `SELECT tablename, indexname FROM pg_indexes WHERE schemaname = $1`,
        [schemaName]
      ),
      db.query<{ relname: string; relrowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relkind = 'r'`,
        [schemaName]
      ),
    ]);

    const rlsMap = new Map(rlsRes.rows.map((r) => [r.relname, Boolean(r.relrowsecurity)]));
    const tables = tablesRes.rows.map((t) => ({
      name: t.name,
      rlsEnabled: rlsMap.get(t.name) ?? false,
      columns: colsRes.rows
        .filter((c) => c.table_name === t.name)
        .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === 'YES' })),
      indexes: idxRes.rows.filter((i) => i.tablename === t.name).map((i) => i.indexname),
    }));

    return reply.send({ schema: schemaName, tables, relationships: fksRes.rows });
  });

  // ---- Automatic TypeScript Type Generation ----
  app.get('/v1/schema/types', { preHandler: requireServiceKey }, async (request, reply) => {
    const schemaName = projectSchemaName(request.project!.id);
    const colsRes = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position`,
      [schemaName]
    );
    const mapPgType = (dt: string): string => {
      if (dt.includes('int') || dt === 'numeric' || dt === 'double precision' || dt === 'real') return 'number';
      if (dt === 'boolean') return 'boolean';
      if (dt === 'json' || dt === 'jsonb') return 'Record<string, unknown>';
      return 'string';
    };
    const grouped = new Map<string, Array<{ name: string; ts: string; nullable: boolean }>>();
    for (const row of colsRes.rows) {
      if (!grouped.has(row.table_name)) grouped.set(row.table_name, []);
      grouped.get(row.table_name)!.push({
        name: row.column_name,
        ts: mapPgType(row.data_type),
        nullable: row.is_nullable === 'YES',
      });
    }
    const lines = ['// Auto-generated by Stackwire Cloud', 'export interface Database {', '  public: {', '    Tables: {'];
    for (const [table, cols] of grouped) {
      lines.push(`      ${table}: {`);
      lines.push('        Row: {');
      for (const c of cols) {
        lines.push(`          ${c.name}: ${c.ts}${c.nullable ? ' | null' : ''};`);
      }
      lines.push('        };');
      lines.push('      };');
    }
    lines.push('    };', '  };', '}');
    return reply.send({ typescript: lines.join('\n'), tableCount: grouped.size });
  });
}
