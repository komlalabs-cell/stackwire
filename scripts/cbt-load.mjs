// Synthetic, in-process only. Run after npm run build:api
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../apps/api/dist/app.js';
import {loadConfig} from '../apps/api/dist/config.js';
import {signToken} from '../apps/api/dist/utils/crypto.js';
import {projectSchemaName} from '../apps/api/dist/utils/identifiers.js';
import {applyBlueprintToProject} from '../apps/api/dist/utils/blueprints.js';
assert(process.env.NODE_ENV==='test' && !process.env.DATABASE_URL && !process.env.VERCEL);
const adminSecret=randomUUID(),jwtSecret=randomUUID();
const {app,db}=await buildApp({config:loadConfig({adminSecret,jwtSecret}),inMemoryDb:true,logger:false});
try {
  const p=(await app.inject({method:'POST',url:'/v1/platform/projects',headers:{'x-admin-secret':adminSecret},payload:{name:'Local synthetic exams'}})).json().project;
  await applyBlueprintToProject(db,p.id,'cbt');
  const table=projectSchemaName(p.id)+'.sw_exam_attempts';
  const answers=Array.from({length:50},(_,i)=>i%4);
  await db.query(`INSERT INTO _msb_users(id,project_id,email,password_hash,email_verified,active_session_id)
    SELECT gen_random_uuid(),$1,'p'||i||'@example.invalid','disabled',true,gen_random_uuid()::text FROM generate_series(1,1500) i`,[p.id]);
  await db.query(`INSERT INTO _msb_auth_sessions(id,project_id,user_id,expires_at)
    SELECT active_session_id::uuid,project_id,id,NOW()+interval '1 hour' FROM _msb_users WHERE project_id=$1`,[p.id]);
  await db.query(`INSERT INTO ${table}(exam_id,user_id,opens_at,deadline,answer_key,revision)
    SELECT $1,id,now()-interval '1 minute',now()+interval '1 hour',$2::jsonb,0 FROM _msb_users WHERE project_id=$3`,
    [randomUUID(),JSON.stringify(answers),p.id]);
  const users=(await db.query(`SELECT u.id,email,active_session_id,t.id AS attempt FROM _msb_users u JOIN ${table} t ON t.user_id=u.id`)).rows;
  assert.equal(users.length,1500);
  for(const n of [500,1000]){
    const candidates=users.splice(0,n).map(u=>({...u,token:signToken({sub:u.id,projectId:p.id,email:u.email,role:'authenticated',sid:u.active_session_id,type:'access'},jwtSecret,'1h')}));
    const wave=async(name,payload,check)=>{
      const start=performance.now(), times=[];
      const results=await Promise.allSettled(candidates.map(async u=>{
        const r=await app.inject({url:'/v1/cbt/attempts/'+u.attempt,method:payload?'PUT':'GET',headers:{'x-api-key':p.anonKey,authorization:'Bearer '+u.token},payload});
        assert.equal(r.statusCode,200);
        assert(!('answer_key' in r.json()) && !('score' in r.json()));
        check(r.json(),u);
        times.push(Math.round(performance.now()-start));
      }));
      times.sort((a,b)=>a-b);
      console.log(n,name,'OK',times.length,'errors',n-times.length,'p95 ms',times[Math.ceil(n*0.95)-1]);
      const failed=results.find(r=>r.status==='rejected');
      if(failed) throw failed.reason;
    };
    await wave('start',undefined,r=>assert.equal(r.revision,0));
    const draft=answers.map((a,i)=>i<15?a:null);
    await wave('autosave',{revision:0,answers:draft},r=>assert.equal(r.revision,1));
    await wave('resume',undefined,r=>assert.deepEqual(r.answers,draft));
    await wave('submit',{revision:1,answers,submit:true},(r,u)=>{assert(r.receipt);u.receipt=r.receipt});
    await wave('retry',{revision:1,answers,submit:true},(r,u)=>assert(r.replayed && u.receipt===r.receipt));
  }
  const saved=await db.query(`SELECT count(distinct receipt)::int AS total FROM ${table} WHERE revision=2 AND score=50`);
  assert.equal(saved.rows[0].total,1500);
  console.log('Verified 1500 unique receipts, scores and revisions');
} finally { await app.close(); }
