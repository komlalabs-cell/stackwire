import {notifyOperations,poolAlerts} from '../utils/monitoring.js';
import {archiveStore,writeArchive} from '../utils/archive.js';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { DbClient, DbConnection } from '../db/client.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';

// JSONB may reorder object keys. Hash the JSON representation read back by clients.
function checksum(value: unknown) {
  const serialized = JSON.stringify(value, (_, entry) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.keys(entry).sort().map(k => [k,entry[k]])) : entry);
  return createHash('sha256').update(serialized).digest('hex');
}

export async function exportProjectSnapshot(db: DbClient, projectId: string) {
  return db.transaction(async tx => {
    await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    return readSnapshot(tx,projectId);
  });
}

async function readSnapshot(db: DbConnection, projectId: string) {
  const projRes = await db.query(
    `SELECT id, name, slug, plan_tier, never_pauses, single_device_auth, created_at
     FROM _msb_projects WHERE id = $1 LIMIT 1`,
    [projectId]
  );
  if (!projRes.rows[0]) {
    return null;
  }

  const tablesRes = await db.query<{ name: string; schema_def: unknown }>(
    `SELECT name, schema_def FROM _msb_tables WHERE project_id = $1`,
    [projectId]
  );
  const policiesRes = await db.query(
    `SELECT table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column
     FROM _msb_policies WHERE project_id = $1`,
    [projectId]
  );
  const functionsRes = await db.query(
    `SELECT slug, description, code, is_active FROM _msb_functions WHERE project_id = $1`,
    [projectId]
  );
  const bucketsRes = await db.query(
    `SELECT name, is_public FROM _msb_buckets WHERE project_id = $1`,
    [projectId]
  );

  const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');
  const data: Record<string, unknown[]> = {};
  for (const t of tablesRes.rows) {
    const tableIdent = quoteIdent(t.name, 'table name');
    const rowsRes = await db.query(`SELECT * FROM ${schemaIdent}.${tableIdent}`);
    data[t.name] = rowsRes.rows;
  }

  const payload = {
    format: 'stackwire-json-snapshot-v1',
    exportedAt: new Date().toISOString(),
    project: projRes.rows[0],
    tables: tablesRes.rows,
    policies: policiesRes.rows,
    functions: functionsRes.rows,
    buckets: bucketsRes.rows,
    data,
  };
  const sha256 = createHash('sha256').update(JSON.stringify(payload.data)).digest('hex');
  return { ...payload, integrity: { sha256, canonicalSha256: checksum(payload), tableCount: tablesRes.rows.length } };
}

export async function saveProjectBackupSnapshot(
  db: DbClient,
  projectId: string,
  label: string,
  source: 'manual' | 'scheduled'
) {
  const snapshot = await exportProjectSnapshot(db, projectId);
  if (!snapshot) return null;

  const jsonStr = JSON.stringify(snapshot);
  const sizeBytes = Buffer.byteLength(jsonStr, 'utf8');
  const id = randomUUID();

  const inserted = await db.query<{
    id: string;
    label: string;
    source: string;
    size_bytes: number;
    created_at: string;
  }>(
    `INSERT INTO _msb_backups (id, project_id, label, source, size_bytes, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     RETURNING id, label, source, size_bytes, created_at`,
    [id, projectId, label, source, sizeBytes, jsonStr]
  );

  // Independent credentials and bucket. Keep the local snapshot even if the archive is unavailable.
  let archiveState='disabled';
  let store:ReturnType<typeof archiveStore>=null;
  try {
    store=archiveStore();
    if (store) {
      const bytes=await writeArchive(store,'stackwire/'+projectId+'/'+id+'.json.gz',jsonStr);
      await db.query("UPDATE _msb_backups SET archive_state='verified',archive_bytes=$2 WHERE id=$1",[id,bytes]);
      archiveState='verified';
    }
  } catch {
    archiveState='failed';
    await db.query("UPDATE _msb_backups SET archive_state='failed' WHERE id=$1",[id]);
  } finally { store?.client.destroy(); }
  // Keep latest 7 snapshots per project to protect database storage
  await db.query(
    `DELETE FROM _msb_backups
     WHERE project_id = $1
       AND id NOT IN (
         SELECT id FROM _msb_backups WHERE project_id = $1 ORDER BY created_at DESC LIMIT 7
       )`,
    [projectId]
  );

  return { ...inserted.rows[0], archiveState, integrity: snapshot.integrity };
}

export async function restoreSnapshotIntoProject(
  db: DbClient,
  snapshot: any,
  targetProjectId: string
): Promise<{ restoredTables: number; restoredRows: number; restoredPolicies: number }> {
  const {integrity,...payload} = snapshot;
  if (!integrity?.canonicalSha256 || checksum(payload) !== integrity.canonicalSha256) {
    throw Object.assign(new Error('Snapshot checksum missing or invalid. Export legacy snapshots for manual recovery.'), {statusCode:409});
  }
  return db.transaction(tx => restoreTables(tx,snapshot,targetProjectId));
}

const types: Record<string,string> = {
  text:'TEXT', integer:'INTEGER', bigint:'BIGINT', numeric:'NUMERIC', boolean:'BOOLEAN',
  timestamp:'TIMESTAMPTZ', timestamptz:'TIMESTAMPTZ', jsonb:'JSONB', uuid:'UUID'
};

async function restoreTables(db: DbConnection,snapshot:any,targetProjectId:string) {
  const schemaIdent = quoteIdent(projectSchemaName(targetProjectId), 'schema');
  await db.exec(`CREATE SCHEMA IF NOT EXISTS ${schemaIdent}`);

  let restoredTables = 0;
  let restoredRows = 0;
  let restoredPolicies = 0;

  const tables = Array.isArray(snapshot.tables) ? snapshot.tables : [];
  for (const t of tables) {
    const tableIdent = quoteIdent(t.name, 'table name');
    const cols: Array<{ name: string; type: string; nullable?: boolean; unique?: boolean }> =
      Array.isArray(t.schema_def) ? t.schema_def : [];
    const colDefs = [
      'id UUID PRIMARY KEY DEFAULT gen_random_uuid()',
      ...cols
        .filter((c) => c.name !== 'id' && c.name !== 'created_at' && c.name !== 'updated_at')
        .map((c) => {
          if (!Object.hasOwn(types,c.type)) throw new Error('Unsupported column type');
          return `${quoteIdent(c.name,'column')} ${types[c.type]}${c.nullable === false ? ' NOT NULL' : ''}${c.unique ? ' UNIQUE' : ''}`;
        }),
      'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
      'updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
    ];
    await db.exec(`CREATE TABLE IF NOT EXISTS ${schemaIdent}.${tableIdent} (${colDefs.join(', ')})`);
    await db.query(
      `INSERT INTO _msb_tables (id, project_id, name, schema_def)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (project_id, name) DO NOTHING`,
      [randomUUID(), targetProjectId, t.name, JSON.stringify(cols)]
    );
    restoredTables++;

    const rows = Array.isArray(snapshot.data?.[t.name]) ? snapshot.data[t.name] : [];
    for (const row of rows) {
      const keys = Object.keys(row);
      if (keys.length === 0) continue;
      const colList = keys.map((k) => quoteIdent(k, 'column')).join(', ');
      const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
      const values = keys.map(k => row[k] !== null && cols.some(c=>c.name===k && c.type==='jsonb')
        ? JSON.stringify(row[k]) : row[k]);
      const inserted = await db.query(
        `INSERT INTO ${schemaIdent}.${tableIdent} (${colList}) VALUES (${placeholders}) ON CONFLICT (id) DO NOTHING`,
        values
      );
      restoredRows += inserted.rowCount;
    }
  }

  const policies = Array.isArray(snapshot.policies) ? snapshot.policies : [];
  for (const p of policies) {
    const applied = await db.query(
      `INSERT INTO _msb_policies (id, project_id, table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (project_id, table_name) DO NOTHING`,
      [randomUUID(), targetProjectId, p.table_name, p.select_rule, p.insert_rule, p.update_rule, p.delete_rule, p.owner_column]
    );
    restoredPolicies += applied.rowCount;
  }

  return { restoredTables, restoredRows, restoredPolicies };
}

export function registerBackupRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireAdminSecret: (req: any, rep: any) => Promise<unknown>
) {
  app.get(
    '/v1/platform/projects/:id/export',
    { preHandler: requireAdminSecret },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const snapshot = await exportProjectSnapshot(db, id);
      if (!snapshot) {
        return reply.code(404).send({ error: 'Project not found' });
      }
      return reply.send(snapshot);
    }
  );

  // Restore a saved backup snapshot into a separate isolated target project
  app.post(
    '/v1/platform/backups/:backupId/restore',
    { preHandler: requireAdminSecret },
    async (request, reply) => {
      const { backupId } = request.params as { backupId: string };
      const { targetProjectId } = (request.body ?? {}) as { targetProjectId?: string };
      const bRes = await db.query<{ project_id: string; snapshot: any }>(
        `SELECT project_id, snapshot FROM _msb_backups WHERE id = $1 LIMIT 1`,
        [backupId]
      );
      if (!bRes.rows[0]) {
        return reply.code(404).send({ error: 'Backup snapshot not found' });
      }
      const destProjectId = targetProjectId || bRes.rows[0].project_id;
      const projCheck = await db.query(`SELECT id FROM _msb_projects WHERE id = $1 LIMIT 1`, [destProjectId]);
      if (!projCheck.rows[0]) {
        return reply.code(404).send({ error: 'Target project not found' });
      }
      const report = await restoreSnapshotIntoProject(db, bRes.rows[0].snapshot, destProjectId);
      return reply.send({ restored: true, backupId, targetProjectId: destProjectId, report });
    }
  );

  // Daily Automated Backup Cron (Vercel Cron / external scheduler)
  app.get('/v1/cron/daily-backups', async (request, reply) => {
    const authHeader = String(request.headers.authorization ?? '');
    const adminHeader = String(request.headers['x-admin-secret'] ?? '');
    const cronSecret = process.env.CRON_SECRET;
    const adminSecret = process.env.ADMIN_SECRET;

    const okCron = Boolean(cronSecret && authHeader === `Bearer ${cronSecret}`);
    const okAdmin = Boolean(adminSecret && adminHeader === adminSecret);
    if (!okCron && !okAdmin) {
      return reply.code(401).send({ error: 'Unauthorized cron call' });
    }

    const projectsRes = await db.query<{ id: string }>(`SELECT id FROM _msb_projects`);
    let count = 0, failures=0, archived=0;
    const stamp = new Date().toISOString().slice(0, 10);
    for (const p of projectsRes.rows) {
      try {
        const saved=await saveProjectBackupSnapshot(db,p.id,`Daily auto-backup (${stamp})`,'scheduled');
        if (!saved) { failures++; continue; }
        count++;
        if (saved.archiveState==='verified') archived++;
        if (saved.archiveState==='failed') failures++;
      } catch { failures++; }
    }
    const errors=await db.query<{n:number}>(
      "SELECT count(*)::int AS n FROM _msb_logs WHERE status_code>=500 AND created_at>NOW()-interval '24 hours'");
    const notification=await notifyOperations({backupFailures:failures,serverErrors:errors.rows[0].n,
      poolAlerts:poolAlerts(db.poolStats?.()).length});
    const ok=!failures && !['failed','invalid'].includes(notification);
    return reply.code(ok?200:503).send({ok,backedUpProjects:count,archived,failures,date:stamp,notification});
  });
}

