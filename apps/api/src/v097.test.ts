import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

let suite: Awaited<ReturnType<typeof buildApp>>;
const adminSecret=randomUUID();
let p:any;
beforeAll(async()=>{
  suite=await buildApp({config:loadConfig({adminSecret}),inMemoryDb:true,logger:false});
  p=(await suite.app.inject({method:'POST',url:'/v1/platform/projects',headers:{'x-admin-secret':adminSecret},payload:{name:'Batch read QA'}})).json().project;
},30000);
afterAll(async()=>{await suite?.app.close()});

it('keeps mixed sessions separate and observes account changes on the next request',async()=>{
  const {app,db}=suite;
  const users=[];
  for(const email of ['first@example.invalid','second@example.invalid']){
    const response=await app.inject({method:'POST',url:'/v1/auth/signup',headers:{'x-api-key':p.anonKey},payload:{email,password:randomUUID()}});
    expect(response.statusCode).toBe(201);
    users.push(response.json());
  }
  const [a,b]=users;
  const me=(token:string)=>app.inject({url:'/v1/auth/me',headers:{'x-api-key':p.anonKey,authorization:'Bearer '+token}});
  const mixed=await Promise.all(Array.from({length:132},(_,i)=>me(users[i%2].accessToken)));
  mixed.forEach((res,i)=>{
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe(users[i%2].user.email);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.body).not.toContain('password_hash');
  });
  await db.query('UPDATE _msb_auth_sessions SET revoked_at=NOW() WHERE user_id=$1',[a.user.id]);
  const [lost,kept]=await Promise.all([me(a.accessToken),me(b.accessToken)]);
  expect(lost.statusCode).toBe(401);
  expect(kept.json().user.email).toBe(b.user.email);
  await db.query('UPDATE _msb_users SET is_disabled=true WHERE id=$1',[b.user.id]);
  expect((await me(b.accessToken)).statusCode).toBe(403);
},30000);

it('observes changed and missing policy metadata immediately',async()=>{
  const {app,db}=suite;
  const headers={'x-api-key':p.serviceKey};
  const r=await app.inject({method:'POST',url:'/v1/tables',headers,payload:{
    name:'receipts',access:'public',columns:[{name:'label',type:'text'}]
  }});
  expect(r.statusCode).toBe(201);
  const read=()=>app.inject({url:'/v1/rest/receipts',headers:{'x-api-key':p.anonKey}});
  expect((await read()).statusCode).toBe(200);
  await db.query("UPDATE _msb_policies SET select_rule='service_only' WHERE project_id=$1 AND table_name='receipts'",[p.id]);
  expect((await read()).statusCode).toBe(403);
  await db.query("DELETE FROM _msb_policies WHERE project_id=$1 AND table_name='receipts'",[p.id]);
  expect((await read()).statusCode).toBe(404);
});
it('counts more than 2000 logged requests, excluding other days',async()=>{
  const {app,db}=suite;
  const p=(await app.inject({method:'POST',url:'/v1/platform/projects',headers:{'x-admin-secret':adminSecret},payload:{name:'Separate metrics QA'}})).json().project;
  await db.query(`INSERT INTO _msb_logs(id,project_id,method,path,status_code,duration_ms,created_at)
    SELECT gen_random_uuid(),$1,'GET','/sample',CASE WHEN i<10 THEN 500 ELSE 200 END,100,
     NOW()-interval '2 hours' FROM generate_series(1,2200) i`,[p.id]);
  await db.query(`INSERT INTO _msb_logs(id,project_id,method,path,status_code,duration_ms,created_at)
    VALUES (gen_random_uuid(),$1,'GET','/old',500,200000,NOW()-interval '25 hours')`,[p.id]);
  const r=await app.inject({url:'/v1/logs/stats',headers:{'x-api-key':p.serviceKey}});
  expect(r.statusCode).toBe(200);
  const stats=r.json().requests;
  expect(stats.total).toBe(2200);
  expect(stats.failed).toBe(9);
  expect(stats.p95LatencyMs).toBe(100);
  expect(stats.slowRequests.every((s:any)=>s.path!=='/old')).toBe(true);
});

it('paginates and searches across the entire project, returning only safe user fields',async()=>{
  const {app,db}=suite;
  await db.query(`INSERT INTO _msb_users(id,project_id,email,password_hash,phone)
    SELECT gen_random_uuid(),$1,'person'||i||'@example.invalid','test-only','test-'||i
    FROM generate_series(1,201) i`,[p.id]);
  const list=(query:string)=>app.inject({url:'/v1/auth/users?'+query,headers:{'x-api-key':p.serviceKey}});
  const first=await list('page=1&limit=100&search=person');
  expect(first.statusCode).toBe(200);
  expect(first.json().matched).toBe(201);
  expect(first.json().users).toHaveLength(100);
  expect(first.body).not.toContain('test-only');
  expect((await list('page=3&limit=100&search=person')).json().users).toHaveLength(1);
  expect((await list('search=TEST-201')).json().matched).toBe(1);
  expect((await list('page=1&limit=501')).statusCode).toBe(400);
});
