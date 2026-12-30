// Run only inside a disposable CI job. No external database or host parameters.
import assert from 'node:assert/strict';
import {randomUUID,createHmac,createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {buildApp} from '../apps/api/dist/app.js';
import {loadConfig} from '../apps/api/dist/config.js';
import {hashPassword} from '../apps/api/dist/utils/crypto.js';
import {projectSchemaName} from '../apps/api/dist/utils/identifiers.js';
import {applyBlueprintToProject} from '../apps/api/dist/utils/blueprints.js';
import {saveProjectBackupSnapshot,restoreSnapshotIntoProject} from '../apps/api/dist/routes/backups.js';
assert(process.env.NODE_ENV==='test' && process.env.GITHUB_ACTIONS==='true' && !process.env.DATABASE_URL && !process.env.VERCEL);
const adminSecret=randomUUID(), password=randomUUID(), exam=randomUUID();
const config=loadConfig({adminSecret,jwtSecret:randomUUID(),databaseUrl:process.env.CANDIDATE==='1'?'postgres://postgres@127.0.0.1:5432/sw_candidate':'postgres://postgres@127.0.0.1:5432/sw_rehearsal'});
const servers=[], stats={}, started=performance.now();
try {
  for(let i=0;i<2;i++){
    const server=await buildApp({config,logger:false});
    servers.push(server);
    server.url=await server.app.listen({host:'127.0.0.1',port:0});
  }
  const {db}=servers[0];
  async function request(base,path,headers,method,body,status=200){
    const response=await fetch(base+path,{method,headers:{...headers,...(body?{'content-type':'application/json'}:{})},
      body:JSON.stringify(body),signal:AbortSignal.timeout(60000)});
    assert(status?response.status===status:response.ok,method+' '+path.split('/').slice(0,4).join('/')+' HTTP '+response.status);
    const data=await response.json();
    assert(!('answer_key' in data || 'score' in data));
    return data;
  }
  const project=async()=> (await request(servers[0].url,'/v1/platform/projects',{'x-admin-secret':adminSecret},'POST',{name:'Exam QA '+randomUUID().slice(0,8)},0)).project;
  const p=await project(),target=await project();
  for(const slug of ['lms','cbt']) await applyBlueprintToProject(db,p.id,slug);
  const schema=projectSchemaName(p.id), table=schema+'.sw_exam_attempts';
  const key=Array.from({length:50},(_,i)=>(i*3+1)%4);
  const paper=key.map((answer,i)=>({prompt:'What is '+(i+1)+' + 7?',options:[0,1,2,3].map(j=>i+8+j-answer)}));
  await db.query('INSERT INTO '+schema+'.lessons(title) VALUES ($1)',[JSON.stringify(paper)]);
  await db.query("INSERT INTO _msb_users(id,project_id,email,password_hash,email_verified) SELECT gen_random_uuid(),$1,'student'||i||'@example.invalid',$2,true FROM generate_series(1,1000) i",[p.id,hashPassword(password)]);
  await db.query("INSERT INTO "+table+"(exam_id,user_id,opens_at,deadline,answer_key,revision) SELECT $1,id,now()-interval '1 minute',now()+interval '20 minutes',$2::jsonb,0 FROM _msb_users WHERE project_id=$3",[exam,JSON.stringify(key),p.id]);
  const students=(await db.query('SELECT u.id,email,t.id AS attempt FROM _msb_users u JOIN '+table+' t ON t.user_id=u.id ORDER BY email')).rows;
  assert.equal(students.length,1000);
  // Trusted school gateway with one opaque, signed bucket per enrolled student.
  async function send(u,name,body,status=200){
    const start=performance.now(), ts=String(Date.now());
    const mac=createHmac('sha256',p.serviceKey).update('sw-client:'+u.client+'.'+ts).digest('hex');
    const headers={'x-api-key':p.anonKey,'x-sw-client':u.client+'.'+ts+'.'+mac};
    if(u.token) headers.authorization='Bearer '+u.token;
    const path=name==='refresh'?'/v1/auth/refresh':name==='login'?'/v1/auth/login':name==='paper'?'/v1/rest/lessons':'/v1/cbt/attempts/'+u.attempt;
    const r=await request(servers[u.seq++%2].url,path,headers,(name==='login'||name==='refresh')?'POST':body?'PUT':'GET',body,status);
    (stats[name]??=[]).push(Math.round(performance.now()-start));
    return r;
  }
  await Promise.all(students.map(async(u,i)=>{
    await wait(i*60);
    u.seq=i;
    u.client=createHash('sha256').update(u.id).digest('hex');
    const session=await send(u,'login',{email:u.email,password});
    u.token=session.accessToken; u.refresh=session.refreshToken;
    assert(u.token);
    assert.equal((await send(u,'start')).questionCount,50);
    const questions=JSON.parse((await send(u,'paper')).data[0].title);
    assert.deepEqual(questions,paper);
    u.answers=Array(50).fill(null);
    u.expected=i%51;
    u.choices=questions.map(({options},j)=>(options.indexOf(j+8)+(j<u.expected?0:1))%4);
  }));
  console.log('EXAM login and paper delivery complete');
  const timed=process.env.TIMED_EXAM==='1';
  const began=Date.now();
  for(let j=0;j<50;j++){
    if(timed) await wait(Math.max(0,began+j*6000-Date.now()));
    await Promise.all(students.map(async(u,i)=>{
      await wait((i*37+j*71)%1500);
      if(timed && j===24) {
        const renewed=await send(u,'refresh',{refreshToken:u.refresh});
        assert(renewed.accessToken && renewed.accessToken!==u.token);
        u.token=renewed.accessToken;
      }
      u.answers[j]=u.choices[j];
      const payload={revision:j,answers:u.answers};
      const r=await send(u,'save',payload);
      assert.equal(r.revision,j+1);
      assert.deepEqual(r.answers,u.answers);
      if(j===24){
        const resumed=await send(u,'resume');
        assert.deepEqual(resumed.answers,u.answers);
        assert.equal(resumed.revision,25);
        if(i%10===0) await send(u,'stale',{...payload,answers:Array(50).fill(null)},409);
      }
    }));
  }
  if(timed) await wait(Math.max(0,began+300000-Date.now()));
  await Promise.all(students.map(async u=>{
    const body={revision:50,answers:u.answers,submit:true};
    u.receipt=(await send(u,'submit',body)).receipt;
    assert(u.receipt);
    const retry=await send(u,'retry',body);
    assert(retry.replayed && retry.receipt===u.receipt);
  }));
  const byId=new Map(students.map(u=>[u.attempt,u]));
  async function reconcile(projectId){
    const rows=(await db.query('SELECT * FROM '+projectSchemaName(projectId)+'.sw_exam_attempts')).rows;
    assert.equal(rows.length,1000);
    assert.equal(new Set(rows.map(r=>r.receipt)).size,1000);
    for(const r of rows){
      const u=byId.get(r.id);
      assert.equal(r.user_id,u.id);
      assert.equal(r.score,u.expected);
      assert.equal(r.revision,51);
      assert.equal(r.receipt,u.receipt);
      assert.deepEqual(r.answers,u.answers);
    }
  }
  await reconcile(p.id);
  const saved=await saveProjectBackupSnapshot(db,p.id,'CI','manual');
  const snapshot=(await db.query('SELECT snapshot FROM _msb_backups WHERE id=$1',[saved.id])).rows[0].snapshot;
  await restoreSnapshotIntoProject(db,snapshot,target.id);
  await reconcile(target.id);
  console.log('EXAM 1000 originals and restored grades, answers, user IDs and unique receipts verified');
} finally {
  for(const [name,times] of Object.entries(stats)){
    times.sort((a,b)=>a-b);
    console.log('EXAM',name,times.length,'p50/p95/p99/max ms',...[.5,.95,.99,1].map(q=>times[Math.ceil(q*times.length)-1]));
  }
  console.log('EXAM seconds',(performance.now()-started)/1000);
  for(const {app} of servers) await app.close();
}
