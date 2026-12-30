import {createHash} from 'node:crypto';
import { coalesce } from '../utils/coalesce.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DbClient } from '../db/client.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';
import { getTablePolicy, type AccessRule, type TablePolicy } from './policies.js';
import type { RealtimeHub } from './realtime.js';

const RESERVED_QUERY_PARAMS = new Set([
  'select',
  'order',
  'limit',
  'offset',
  'count',
  'on_conflict',
  'include',
]);

interface WhereClauseResult {
  sql: string;
  params: unknown[];
  hasFilters: boolean;
}

function parseFilterValue(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw !== '' && !Number.isNaN(Number(raw)) && /^-?\d+(\.\d+)?$/.test(raw)) {
    return Number(raw);
  }
  return raw;
}

function buildWhereClause(
  query: Record<string, unknown>,
  startParamIndex = 1,
  extraCondition?: { sql: string; param: unknown }
): WhereClauseResult {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = startParamIndex;

  for (const [key, rawValue] of Object.entries(query)) {
    if (RESERVED_QUERY_PARAMS.has(key) || rawValue === undefined) continue;
    const colIdent = quoteIdent(key, 'filter column');
    const expr = String(rawValue);

    const dotIndex = expr.indexOf('.');
    if (dotIndex === -1) {
      conditions.push(`${colIdent} = $${idx++}`);
      params.push(parseFilterValue(expr));
      continue;
    }

    const op = expr.slice(0, dotIndex);
    const val = expr.slice(dotIndex + 1);

    switch (op) {
      case 'eq':
        conditions.push(`${colIdent} = $${idx++}`);
        params.push(parseFilterValue(val));
        break;
      case 'neq':
        conditions.push(`${colIdent} != $${idx++}`);
        params.push(parseFilterValue(val));
        break;
      case 'gt':
        conditions.push(`${colIdent} > $${idx++}`);
        params.push(parseFilterValue(val));
        break;
      case 'gte':
        conditions.push(`${colIdent} >= $${idx++}`);
        params.push(parseFilterValue(val));
        break;
      case 'lt':
        conditions.push(`${colIdent} < $${idx++}`);
        params.push(parseFilterValue(val));
        break;
      case 'lte':
        conditions.push(`${colIdent} <= $${idx++}`);
        params.push(parseFilterValue(val));
        break;
      case 'like':
        conditions.push(`${colIdent} LIKE $${idx++}`);
        params.push(val);
        break;
      case 'ilike':
        conditions.push(`${colIdent} ILIKE $${idx++}`);
        params.push(val);
        break;
      case 'is':
        if (val === 'null') conditions.push(`${colIdent} IS NULL`);
        else if (val === 'true') conditions.push(`${colIdent} IS TRUE`);
        else if (val === 'false') conditions.push(`${colIdent} IS FALSE`);
        else throw new Error(`Unsupported "is" filter value: ${val}`);
        break;
      case 'in': {
        const inner = val.startsWith('(') && val.endsWith(')') ? val.slice(1, -1) : val;
        const items = inner
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map(parseFilterValue);
        if (items.length === 0) {
          conditions.push('FALSE');
        } else {
          const placeholders = items.map(() => `$${idx++}`).join(', ');
          conditions.push(`${colIdent} IN (${placeholders})`);
          params.push(...items);
        }
        break;
      }
      default:
        throw new Error(`Unsupported filter operator "${op}" on column "${key}"`);
    }
  }

  const userFiltersExist = conditions.length > 0;
  if (extraCondition) {
    conditions.push(`${extraCondition.sql} = $${idx++}`);
    params.push(extraCondition.param);
  }

  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
    hasFilters: userFiltersExist,
  };
}

function serializeValue(val: unknown): unknown {
  if (val !== null && typeof val === 'object' && !(val instanceof Date)) {
    return JSON.stringify(val);
  }
  return val;
}

function checkRuleAccess(
  rule: AccessRule,
  request: FastifyRequest,
  reply: FastifyReply
): boolean {
  if (request.keyRole === 'service') return true;
  if (rule === 'service_only') {
    reply.code(403).send({ error: 'Forbidden: table policy requires service_role key' });
    return false;
  }
  if ((rule === 'authenticated' || rule === 'owner') && !request.authUser) {
    reply.code(401).send({ error: 'Unauthorized: table policy requires user access token' });
    return false;
  }
  return true;
}

function readableRows(rows: Record<string, unknown>[], policy: TablePolicy, request: FastifyRequest) {
  if (request.keyRole === 'service' || policy.selectRule === 'public') return rows;
  if (policy.selectRule === 'service_only' || !request.authUser) return [];
  if (policy.selectRule === 'authenticated') return rows;
  return rows.filter((row) => row[policy.ownerColumn] === request.authUser!.id);
}

export function registerRestRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireProjectKey: (req: any, rep: any) => Promise<unknown>,
  hub?: RealtimeHub
) {
  const lookup=coalesce(async (key:string)=>{
    const [pid,table]=JSON.parse(key) as [string,string];
    const result=await db.query<TablePolicy>(`
      SELECT p.select_rule AS "selectRule",p.insert_rule AS "insertRule",
             p.update_rule AS "updateRule",p.delete_rule AS "deleteRule",p.owner_column AS "ownerColumn"
      FROM _msb_tables t JOIN _msb_policies p ON p.project_id=t.project_id AND p.table_name=t.name
      WHERE t.project_id=$1 AND t.name=$2 LIMIT 1`,[pid,table]);
    return result.rows[0];
  });
  const hasTimestamp=coalesce(async (relation:string)=>{
    const r=await db.query(`SELECT 1 FROM pg_catalog.pg_attribute
      WHERE attrelid=to_regclass($1) AND attname='updated_at' AND atttypid='timestamptz'::regtype AND NOT attisdropped LIMIT 1`,[relation]);
    return r.rows.length>0;
  });

  app.get(
    '/v1/rest/:table',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      const query = (request.query ?? {}) as Record<string, unknown>;
      const projectId = request.project!.id;

      let tableIdent: string;
      try {
        tableIdent = quoteIdent(table, 'table name');
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const policy=await lookup(JSON.stringify([projectId,table]));
      if (!policy) {
        return reply.code(404).send({ error: `Table "${table}" not found` });
      }

      if (!checkRuleAccess(policy.selectRule, request, reply)) return;

      const ownerFilter =
        request.keyRole !== 'service' && policy.selectRule === 'owner'
          ? { sql: quoteIdent(policy.ownerColumn, 'owner column'), param: request.authUser!.id }
          : undefined;

      const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');

      let selectSql = '*';
      if (typeof query.select === 'string' && query.select.trim() !== '' && query.select !== '*') {
        try {
          selectSql = query.select
            .split(',')
            .map((c) => quoteIdent(c.trim(), 'select column'))
            .join(', ');
        } catch (err: any) {
          return reply.code(400).send({ error: err.message });
        }
      }

      let orderSql = '';
      if (typeof query.order === 'string' && query.order.trim() !== '') {
        const [col, dir = 'asc'] = query.order.trim().split('.');
        try {
          const colIdent = quoteIdent(col, 'order column');
          const direction = dir.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
          orderSql = `ORDER BY ${colIdent} ${direction}${col === 'id' ? '' : ', "id" ASC'}`;
        } catch (err: any) {
          return reply.code(400).send({ error: err.message });
        }
      }

      const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 1000);
      const offset = Math.max(Number(query.offset ?? 0) || 0, 0);

      let where: WhereClauseResult;
      try {
        where = buildWhereClause(query, 1, ownerFilter);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const sql = `SELECT ${selectSql} FROM ${schemaIdent}.${tableIdent} ${where.sql} ${orderSql} LIMIT ${limit} OFFSET ${offset}`;
      const res = await db.query<Record<string, unknown>>(sql, where.params);

      // Optional nested relational joins: ?include=child_table1,child_table2
      if (typeof query.include === 'string' && query.include.trim() !== '' && res.rows.length > 0) {
        const parentIds = res.rows.map((r) => r.id).filter(Boolean);
        const childTables = query.include
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);

        for (const child of childTables) {
          let childIdent: string;
          try {
            childIdent = quoteIdent(child, 'include table');
          } catch (err: any) {
            return reply.code(400).send({ error: err.message });
          }

          const metaRes = await db.query<{
            schema_def: Array<{ name: string; references?: { table: string; column?: string } }>;
          }>(
            `SELECT schema_def FROM _msb_tables WHERE project_id = $1 AND name = $2 LIMIT 1`,
            [projectId, child]
          );
          if (!metaRes.rows[0]) continue;

          const childPolicy = await getTablePolicy(db, projectId, child);
          const restrictChild = request.keyRole !== 'service';
          if (restrictChild && childPolicy.selectRule !== 'public' &&
              (childPolicy.selectRule === 'service_only' || !request.authUser)) continue;

          const fkCol = metaRes.rows[0].schema_def.find(
            (c) => c.references?.table === table
          )?.name;
          const fallbackCol = table.endsWith('s') ? `${table.slice(0, -1)}_id` : `${table}_id`;
          const joinCol = fkCol ?? fallbackCol;
          const joinColIdent = quoteIdent(joinCol, 'join column');

          const placeholders = parentIds.map((_, i) => `$${i + 1}`).join(', ');
          const params = [...parentIds];
          let ownerCondition = '';
          if (restrictChild && childPolicy.selectRule === 'owner' && request.authUser) {
            params.push(request.authUser.id);
            ownerCondition = ` AND ${quoteIdent(childPolicy.ownerColumn, 'owner column')} = $${params.length}`;
          }
          const childRowsRes = await db.query<Record<string, unknown>>(
            `SELECT * FROM ${schemaIdent}.${childIdent} WHERE ${joinColIdent} IN (${placeholders})${ownerCondition}`,
            params
          );

          const grouped = new Map<unknown, Record<string, unknown>[]>();
          for (const cr of childRowsRes.rows) {
            const key = cr[joinCol];
            const list = grouped.get(key) ?? [];
            list.push(cr);
            grouped.set(key, list);
          }

          for (const parentRow of res.rows) {
            parentRow[child] = grouped.get(parentRow.id) ?? [];
          }
        }
      }

      let total: number | undefined;
      if (query.count === 'exact') {
        const countRes = await db.query<{ total: number }>(
          `SELECT COUNT(*)::int AS total FROM ${schemaIdent}.${tableIdent} ${where.sql}`,
          where.params
        );
        total = countRes.rows[0]?.total ?? 0;
      }

      return reply.send({ data: res.rows, count: res.rows.length, ...(total !== undefined ? { total } : {}) });
    }
  );

  app.post(
    '/v1/rest/:table',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      const query = (request.query ?? {}) as Record<string, unknown>;
      const projectId = request.project!.id;

      let tableIdent: string;
      try {
        tableIdent = quoteIdent(table, 'table name');
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const policy=await lookup(JSON.stringify([projectId,table]));
      if (!policy) {
        return reply.code(404).send({ error: `Table "${table}" not found` });
      }

      if (!checkRuleAccess(policy.insertRule, request, reply)) return;

      const body = request.body;
      const rawRows = Array.isArray(body) ? body : [body];
      if (
        rawRows.length === 0 ||
        rawRows.some((r) => !r || typeof r !== 'object' || Array.isArray(r))
      ) {
        return reply.code(400).send({ error: 'Request body must be a JSON object or non-empty array of objects' });
      }

      const rowsInput = rawRows.map((r) => {
        const copy = { ...(r as Record<string, unknown>) };
        if (request.keyRole !== 'service' && policy.insertRule === 'owner') {
          copy[policy.ownerColumn] = request.authUser!.id;
        }
        return copy;
      });

      const columns = Object.keys(rowsInput[0]);
      if (request.keyRole!=='service' && columns.includes('updated_at')) {
        return reply.code(400).send({error:'updated_at is server-managed'});
      }
      if (columns.length === 0) {
        return reply.code(400).send({ error: 'Insert object must have at least one column' });
      }

      let colIdents: string[];
      try {
        colIdents = columns.map((c) => quoteIdent(c, 'column name'));
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      let conflictSql = '';
      let conflictOwner: string | undefined;
      if (typeof query.on_conflict === 'string' && query.on_conflict.trim() !== '') {
        try {
          const conflictNames = query.on_conflict.split(',').map((column) => column.trim());
          const conflictCols = conflictNames.map((column) => quoteIdent(column, 'conflict column'));
          const updateCols = columns
            .filter((column) => !conflictNames.includes(column));
          if (updateCols.length > 0) {
            if (!checkRuleAccess(policy.updateRule, request, reply)) return;
            if (request.keyRole !== 'service' && policy.updateRule === 'owner') {
              conflictOwner = request.authUser!.id;
              const ownerIndex = updateCols.indexOf(policy.ownerColumn);
              if (ownerIndex >= 0) updateCols.splice(ownerIndex, 1);
            }
          }
          if (updateCols.length > 0) {
            const assignments = updateCols.map((column) => {
              const ident = quoteIdent(column, 'column name');
              return `${ident} = EXCLUDED.${ident}`;
            });
            if (!columns.includes('updated_at') && await hasTimestamp(quoteIdent(projectSchemaName(projectId),'schema')+'.'+tableIdent)) {
              assignments.push(`updated_at=GREATEST(clock_timestamp(),${tableIdent}.updated_at+interval '1 millisecond')`);
            }
            conflictSql = ` ON CONFLICT (${conflictCols.join(', ')}) DO UPDATE SET ${assignments.join(', ')}`;
          } else {
            conflictSql = ` ON CONFLICT (${conflictCols.join(', ')}) DO NOTHING`;
          }
        } catch (err: any) {
          return reply.code(400).send({ error: err.message });
        }
      }

      const params: unknown[] = [];
      let idx = 1;
      const valueTuples = rowsInput.map((record) => {
        const placeholders = columns.map((c) => {
          params.push(serializeValue(record[c] ?? null));
          return `$${idx++}`;
        });
        return `(${placeholders.join(', ')})`;
      });
      if (conflictOwner && conflictSql.includes('DO UPDATE')) {
        params.push(conflictOwner);
        conflictSql += ` WHERE ${tableIdent}.${quoteIdent(policy.ownerColumn, 'owner column')} = $${params.length}`;
      }

      const idempotencyKey = String(request.headers['x-idempotency-key'] ?? '').trim().slice(0, 128);
      const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');
      const sql = `INSERT INTO ${schemaIdent}.${tableIdent} (${colIdents.join(', ')}) VALUES ${valueTuples.join(', ')}${conflictSql} RETURNING *`;

      try {
        // Reserve the receipt and commit the write together. Concurrent retries wait on the unique key.
        const res = idempotencyKey ? await db.transaction(async tx => {
          const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
          const scope = digest([table, request.keyRole, request.authUser?.id, idempotencyKey]);
          const fingerprint = digest([request.query, request.body]);
          const key = [projectId,scope];
          const reservation = await tx.query(
            `INSERT INTO _msb_idempotency_keys (project_id,idempotency_key,method,path,status_code,response_body)
             VALUES ($1,$2,'POST',$3,201,'{}') ON CONFLICT DO NOTHING RETURNING project_id`,
            [...key,fingerprint]);
          if (!reservation.rowCount) {
            const prior = (await tx.query<{path:string;response_body:{data:Record<string,unknown>[]}}>(
              'SELECT path,response_body FROM _msb_idempotency_keys WHERE project_id=$1 AND idempotency_key=$2', key)).rows[0];
            if (!prior || prior.path !== fingerprint) return null;
            return {replay:true,rows:prior.response_body.data};
          }
          const result = await tx.query(sql, params);
          await tx.query('UPDATE _msb_idempotency_keys SET response_body=$3::jsonb WHERE project_id=$1 AND idempotency_key=$2',
            [...key,JSON.stringify({data:readableRows(result.rows,policy,request)})]);
          return {replay:false,rows:result.rows};
        }) : {replay:false,rows:(await db.query(sql,params)).rows};
        if (!res) return reply.code(409).send({error:'Idempotency key used with different data'});
        const responsePayload = {data:readableRows(res.rows,policy,request)};
        if (res.replay) return reply.code(201).send({...responsePayload,idempotentReplay:true});
        hub?.broadcast(projectId, `table:${table}`, {
          type: 'db_change',
          table,
          event: 'INSERT',
          data: res.rows,
        }, policy.selectRule !== 'public');
        return reply.code(201).send(responsePayload);
      } catch (err: any) {
        if (err?.code === '42703') {
          return reply.code(400).send({ error: `Unknown column in insert payload: ${err.message}` });
        }
        if (err?.code === '23505') {
          return reply.code(409).send({ error: `Unique constraint violation: ${err.detail ?? err.message}` });
        }
        if (err?.code === '23502') {
          return reply.code(400).send({ error: `Missing required (NOT NULL) column: ${err.column ?? err.message}` });
        }
        if (err?.code === '23503') {
          return reply.code(400).send({ error: `Foreign key constraint violation: ${err.detail ?? err.message}` });
        }
        throw err;
      }
    }
  );

  app.patch(
    '/v1/rest/:table',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      const query = (request.query ?? {}) as Record<string, unknown>;
      const projectId = request.project!.id;

      let tableIdent: string;
      try {
        tableIdent = quoteIdent(table, 'table name');
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const policy=await lookup(JSON.stringify([projectId,table]));
      if (!policy) {
        return reply.code(404).send({ error: `Table "${table}" not found` });
      }

      if (!checkRuleAccess(policy.updateRule, request, reply)) return;

      const body = request.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0) {
        return reply.code(400).send({ error: 'PATCH body must be a non-empty JSON object' });
      }

      const updateCols = Object.keys(body);
      if (request.keyRole !== 'service' && policy.updateRule === 'owner' && updateCols.includes(policy.ownerColumn)) {
        return reply.code(403).send({ error: 'Only the service key can change row ownership' });
      }
      const setClauses: string[] = [];
      const params: unknown[] = [];
      let idx = 1;

      try {
        for (const col of updateCols) {
          const colIdent = quoteIdent(col, 'column name');
          setClauses.push(`${colIdent} = $${idx++}`);
          params.push(serializeValue(body[col]));
        }
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const ownerFilter =
        request.keyRole !== 'service' && policy.updateRule === 'owner'
          ? { sql: quoteIdent(policy.ownerColumn, 'owner column'), param: request.authUser!.id }
          : undefined;

      let where: WhereClauseResult;
      try {
        where = buildWhereClause(query, idx, ownerFilter);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      if (!where.hasFilters) {
        return reply.code(400).send({ error: 'PATCH requires at least one query filter (e.g. ?id=eq.<uuid>)' });
      }

      const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');
      const expectedUpdatedAt = String(request.headers['x-expected-updated-at'] ?? '').trim();
      const timed = await hasTimestamp(schemaIdent+'.'+tableIdent);
      if (timed && updateCols.includes('updated_at')) return reply.code(400).send({error:'updated_at is server-managed'});
      if (timed) setClauses.push(`updated_at=GREATEST(clock_timestamp(),updated_at+interval '1 millisecond')`);
      const values=[...params,...where.params];
      let predicate=where.sql;
      if (expectedUpdatedAt) {
        if (!timed || !Number.isFinite(Date.parse(expectedUpdatedAt)) || !/^eq\.[^,]+$/.test(String(query.id ?? ''))) {
          return reply.code(400).send({error:'Versioned edits require an id equality filter and valid updated_at'});
        }
        // Compare at the precision exposed by the JSON API within the UPDATE itself.
        values.push(new Date(expectedUpdatedAt).toISOString());
        predicate += ` AND date_trunc('milliseconds',updated_at)=$${values.length}::timestamptz`;
      }
      const sql = `UPDATE ${schemaIdent}.${tableIdent} SET ${setClauses.join(', ')} ${predicate} RETURNING *`;
      const res = await db.query(sql,values);
      if (expectedUpdatedAt && !res.rows.length) {
        const current=buildWhereClause(query,1,ownerFilter);
        const now=await db.query(`SELECT * FROM ${schemaIdent}.${tableIdent} ${current.sql} LIMIT 1`,current.params);
        return reply.code(409).send({error:'Reload before saving this edit',code:'version_conflict',
          serverRow:readableRows(now.rows,policy,request)[0]});
      }
      hub?.broadcast(projectId, `table:${table}`, {
        type: 'db_change',
        table,
        event: 'UPDATE',
        data: res.rows,
      }, policy.selectRule !== 'public');
      return reply.send({ data: readableRows(res.rows, policy, request) });
    }
  );

  app.delete(
    '/v1/rest/:table',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const { table } = request.params as { table: string };
      const query = (request.query ?? {}) as Record<string, unknown>;
      const projectId = request.project!.id;

      let tableIdent: string;
      try {
        tableIdent = quoteIdent(table, 'table name');
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      const policy=await lookup(JSON.stringify([projectId,table]));
      if (!policy) {
        return reply.code(404).send({ error: `Table "${table}" not found` });
      }

      if (!checkRuleAccess(policy.deleteRule, request, reply)) return;

      const ownerFilter =
        request.keyRole !== 'service' && policy.deleteRule === 'owner'
          ? { sql: quoteIdent(policy.ownerColumn, 'owner column'), param: request.authUser!.id }
          : undefined;

      let where: WhereClauseResult;
      try {
        where = buildWhereClause(query, 1, ownerFilter);
      } catch (err: any) {
        return reply.code(400).send({ error: err.message });
      }

      if (!where.hasFilters) {
        return reply.code(400).send({ error: 'DELETE requires at least one query filter (e.g. ?id=eq.<uuid>)' });
      }

      const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');
      const sql = `DELETE FROM ${schemaIdent}.${tableIdent} ${where.sql} RETURNING *`;
      const res = await db.query(sql, where.params);
      hub?.broadcast(projectId, `table:${table}`, {
        type: 'db_change',
        table,
        event: 'DELETE',
        data: res.rows,
      }, policy.selectRule !== 'public');
      return reply.send({ data: readableRows(res.rows, policy, request) });
    }
  );
}

