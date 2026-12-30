// Only an ephemeral, loopback PostgreSQL service on a hosted runner. No production URL support.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../apps/api/dist/app.js';
import {loadConfig} from '../apps/api/dist/config.js';
import {signToken} from '../apps/api/dist/utils/crypto.js';
import {projectSchemaName} from '../apps/api/dist/utils/identifiers.js';
import {applyBlueprintToProject} from '../apps/api/dist/utils/blueprints.js';
import {saveProjectBackupSnapshot,restoreSnapshotIntoProject} from '../apps/api/dist/routes/backups.js';
assert(process.env.NODE_ENV==='test' && process.env.GITHUB_ACTIONS==='true' && !process.env.DATABASE_URL && !process.env.VERCEL);
const adminSecret=randomUUID(),jwtSecret=randomUUID();
const config=loadConfig({adminSecret,jwtSecret,databaseUrl:'postgres://postgres@127.0.0.1:5432/sw_rehearsal'});
// Limit the workload to a private runner. Allow shared loopback for the two test servers.
process.env.RATE_LIMIT_MAX='20000';
const instances=[];
try {
  for(let i=0;i<2;i++){
    const instance=await buildApp({config,logger:false});
    instances.push(instance);
    instance.url=await instance.app.listen({host:'127.0.0.1',port:0});
  }
  const {db}=instances[0];
  async function call(i,path,headers,payload,method=payload?'POST':'GET'){
    const r=await fetch(instances[i%2].url+path,{method,headers:{...headers,...(payload?{'content-type':'application/json'}:{})},
      body:JSON.stringify(payload),signal:AbortSignal.timeout(60000)});
    assert(r.ok,'HTTP '+r.status+' on '+path.split('/').slice(0,3).join('/'));
    return r.json();
  }
  const project=async()=> (await call(0,'/v1/platform/projects',{'x-admin-secret':adminSecret},{name:'Disposable rehearsal'})).project;
  const p=await project(), target=await project();
  const headers={'x-api-key':p.anonKey};
  const credentials={email:'test@example.invalid',password:randomUUID()};
  await call(0,'/v1/auth/signup',headers,credentials);
  const login=await call(1,'/v1/auth/login',headers,credentials);
  await call(0,'/v1/auth/me',{...headers,authorization:'Bearer '+login.accessToken});
  console.log('Cross-instance sign-in and session passed');
  await applyBlueprintToProject(db,p.id,'lms');
  const service={'x-api-key':p.serviceKey};
  const add=await call(0,'/v1/rest/courses',service,{title:'Initial'});
  const row=add.data[0];
  const edit=async i=>fetch(instances[i].url+'/v1/rest/courses?id=eq.'+row.id,{
    method:'PATCH',headers:{...service,'content-type':'application/json','x-expected-updated-at':row.updated_at},
    body:JSON.stringify({title:'Device '+i})});
  const edits=await Promise.all([edit(0),edit(1)]);
  assert.deepEqual(edits.map(r=>r.status).sort(),[200,409]);
  const winner=(await edits.find(r=>r.status===200).json()).data[0];
  assert.equal((await edits.find(r=>r.status===409).json()).serverRow.title,winner.title);
  console.log('Concurrent device edits verified');
  await applyBlueprintToProject(db,p.id,'cbt');
  const table=projectSchemaName(p.id)+'.sw_exam_attempts';
  const answers=Array.from({length:50},(_,i)=>i%4);
  await db.query(`INSERT INTO _msb_users(id,project_id,email,password_hash,email_verified,active_session_id)
    SELECT gen_random_uuid(),$1,'p'||i||'@example.invalid','disabled',true,gen_random_uuid()::text FROM generate_series(1,1500) i`,[p.id]);
  await db.query(`INSERT INTO _msb_auth_sessions(id,project_id,user_id,expires_at)
    SELECT active_session_id::uuid,project_id,id,NOW()+interval '1 hour' FROM _msb_users WHERE project_id=$1 AND email<>'test@example.invalid'`,[p.id]);
  await db.query(`INSERT INTO ${table}(exam_id,user_id,opens_at,deadline,answer_key,revision)
    SELECT $1,id,now()-interval '1 minute',now()+interval '1 hour',$2::jsonb,0 FROM _msb_users
    WHERE project_id=$3 AND email<>'test@example.invalid'`,[randomUUID(),JSON.stringify(answers),p.id]);
  const users=(await db.query(`SELECT u.id,email,active_session_id,t.id AS attempt FROM _msb_users u JOIN ${table} t ON t.user_id=u.id`)).rows;
  for(const n of [500,1000]){
    const candidates=users.splice(0,n).map(u=>({...u,token:signToken({sub:u.id,projectId:p.id,email:u.email,role:'authenticated',sid:u.active_session_id,type:'access'},jwtSecret,'1h')}));
    let phase=0;
    const wave=async(name,payload,check)=>{
      const start=performance.now(), times=[];
      phase++;
      await Promise.all(candidates.map(async(u,i)=>{
        const data=await call(i+phase,'/v1/cbt/attempts/'+u.attempt,{...headers,authorization:'Bearer '+u.token},payload,payload?'PUT':'GET');
        assert(!('answer_key' in data) && !('score' in data));
        check(data,u);
        times.push(Math.round(performance.now()-start));
      }));
      times.sort((a,b)=>a-b);
      console.log(n,name,'ok',times.length,'p95 ms',times[Math.ceil(n*.95)-1]);
    };
    await wave('start',undefined,r=>assert.equal(r.revision,0));
    const draft=answers.map((a,i)=>i<15?a:null);
    await wave('autosave',{revision:0,answers:draft},r=>assert.equal(r.revision,1));
    await wave('resume',undefined,r=>assert.deepEqual(r.answers,draft));
    await wave('submit',{revision:1,answers,submit:true},(r,u)=>{assert(r.receipt);u.receipt=r.receipt});
    await wave('retry',{revision:1,answers,submit:true},(r,u)=>assert(r.replayed && u.receipt===r.receipt));
  }
  const saved=await saveProjectBackupSnapshot(db,p.id,'CI','manual');
  const snap=(await db.query('SELECT snapshot FROM _msb_backups WHERE id=$1',[saved.id])).rows[0].snapshot;
  const result=await restoreSnapshotIntoProject(db,snap,target.id);
  assert.equal(result.restoredRows,1501);
  const check=await db.query(`SELECT count(distinct receipt)::int AS n FROM ${projectSchemaName(target.id)}.sw_exam_attempts WHERE score=50`);
  assert.equal(check.rows[0].n,1500);
  console.log('Restored 1500 distinct graded receipts');
  let cursor=0,count=0;
  const start=Date.now();
  while(Date.now()-start<60000){
    const published=await call(0,'/v1/realtime/publish',headers,{channel:'room',payload:{count}});
    const history=await call(1,'/v1/realtime/messages?channel=room&after='+cursor,headers);
    assert.equal(history.messages.length,1);
    assert.equal(history.messages[0].id,published.message.id);
    cursor=history.nextCursor;
    count++;
    await new Promise(resolve=>setTimeout(resolve,80));
  }
  console.log('Cross-instance replay passed',count,'messages',instances.map(x=>x.db.poolStats()));
} finally {for(const {app} of instances) await app.close()}
