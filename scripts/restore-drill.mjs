// Read an archive using dedicated, read-only credentials or test a downloaded snapshot.
// The only target is a new, disposable, in-memory database.
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {archiveStore,readArchive} from '../apps/api/dist/utils/archive.js';
import {restoreSnapshotIntoProject} from '../apps/api/dist/routes/backups.js';
import {createDbClient} from '../apps/api/dist/db/client.js';
import {runMigrations} from '../apps/api/dist/db/migrations.js';
import assert from 'node:assert/strict';

const [mode,source]=process.argv.slice(2);
assert(source && ['--file','--archive'].includes(mode),'Use --file <snapshot.json> or --archive stackwire/<project>/<backup>.json.gz');
async function download(){
  assert(/^stackwire\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.json\.gz$/.test(source));
  const store=archiveStore();
  assert(store,'Configure a read-only archive account');
  try { return await readArchive(store,source); } finally {store.client.destroy()}
}
const snapshot=JSON.parse((mode==='--archive'?await download():await readFile(source)).toString('utf8'));
const db=await createDbClient({inMemory:true});
try{
  await runMigrations(db);
  const id=randomUUID();
  await db.query("INSERT INTO _msb_projects(id,name,slug,anon_key,service_key) VALUES ($1,'Drill','drill',$2,$3)",[id,randomUUID(),randomUUID()]);
  const report=await restoreSnapshotIntoProject(db,snapshot,id);
  assert.equal(report.restoredRows,Object.values(snapshot.data).reduce((n,rows)=>n+rows.length,0));
  assert.equal(report.restoredTables,snapshot.tables.length);
  assert.equal(report.restoredPolicies,snapshot.policies.length);
  console.log('Isolated restore passed',report);
}finally{await db.close()}
