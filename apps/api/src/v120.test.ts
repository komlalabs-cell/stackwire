import {createHmac,randomUUID} from 'node:crypto';
import {beforeAll,afterAll,afterEach,it,expect,vi} from 'vitest';
import {buildApp} from './app.js';
import {loadConfig} from './config.js';
import {notifyOperations,poolAlerts} from './utils/monitoring.js';
import {projectSchemaName} from './utils/identifiers.js';
import {applyBlueprintToProject} from './utils/blueprints.js';

const adminSecret=randomUUID();
let app:any,db:any,p:any;
beforeAll(async()=>{
  ({app,db}=await buildApp({config:loadConfig({adminSecret,jwtSecret:randomUUID()}),logger:false,inMemoryDb:true}));
  p=(await app.inject({method:'POST',url:'/v1/platform/projects',headers:{'x-admin-secret':adminSecret},payload:{name:'Test operations'}})).json().project;
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()});
afterAll(async()=>{await app.close()});

it('keeps platform diagnostics private and reports project health and quotas',async()=>{
  const status=await app.inject('/status');
  expect(status.statusCode).toBe(200);
  expect(Object.keys(status.json()).sort()).toEqual(['api','checkedAt','database','version']);
  expect(status.headers['cache-control']).toContain('no-store');
  expect((await app.inject('/v1/platform/readiness')).statusCode).toBe(401);
  const stats=(await app.inject({url:'/v1/logs/stats',headers:{'x-api-key':p.serviceKey}})).json();
  expect(stats.operations.limit).toBe(1073741824);
  expect(stats.operations.alerts).toContain('No snapshot in the last 36 hours');
  const outage=vi.spyOn(db,'query').mockRejectedValueOnce(new Error('private database detail'));
  const degraded=await app.inject('/status');
  outage.mockRestore();
  expect(degraded.statusCode).toBe(503);
  expect(degraded.body).not.toContain('private');
});
it('sends aggregate alerts only when needed and configured',async()=>{
  const post=vi.fn().mockResolvedValue({ok:true});
  vi.stubGlobal('fetch',post);
  const event={backupFailures:0,serverErrors:0,poolAlerts:0};
  expect(poolAlerts({errors:1,waiting:6,max:6})).toHaveLength(2);
  vi.stubEnv('STACKWIRE_ALERT_URL','https://example.invalid');
  expect(await notifyOperations(event)).toBe('clear');
  expect(post).not.toHaveBeenCalled();
  expect(await notifyOperations({...event,backupFailures:1})).toBe('sent');
  expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({...event,event:'stackwire.daily-alert',backupFailures:1});
});
it('preserves the previous session if renewal fails, then rotates once',async()=>{
  const headers={'x-api-key':p.anonKey};
  const session=(await app.inject({method:'POST',url:'/v1/auth/signup',headers,payload:{email:randomUUID()+'@example.invalid',password:randomUUID()}})).json();
  const renew=()=>app.inject({method:'POST',url:'/v1/auth/refresh',headers,payload:{refreshToken:session.refreshToken}});
  await db.exec("ALTER TABLE _msb_auth_sessions ADD CONSTRAINT simulate_failure CHECK (revoked_at IS NOT NULL) NOT VALID");
  try {expect((await renew()).statusCode).toBe(503)}
  finally {await db.exec("ALTER TABLE _msb_auth_sessions DROP CONSTRAINT simulate_failure")}
  expect((await renew()).statusCode).toBe(200);
  expect((await renew()).statusCode).toBe(401);
});
it('grades nulls, rejects bad keys, returns one immutable receipt across simultaneous retries',async()=>{
  await applyBlueprintToProject(db,p.id,'cbt');
  const session=(await app.inject({method:'POST',url:'/v1/auth/signup',headers:{'x-api-key':p.anonKey},payload:{email:randomUUID()+'@example.invalid',password:randomUUID()}})).json();
  const table=projectSchemaName(p.id)+'.sw_exam_attempts',id=randomUUID();
  await db.query(`INSERT INTO ${table}(id,user_id,exam_id,opens_at,deadline,answer_key,revision)
    VALUES($1,$2,$3,now(),now()+interval '5 minutes','[0,1,26]',0)`,[id,session.user.id,randomUUID()]);
  const submit=(answers:any[])=>app.inject({method:'PUT',url:'/v1/cbt/attempts/'+id,
    headers:{'x-api-key':p.anonKey,authorization:'Bearer '+session.accessToken},payload:{answers,revision:0,submit:true}});
  expect((await submit([0,null,2])).statusCode).toBe(409);
  await db.exec(`UPDATE ${table} SET answer_key='[0,1,2]'`);
  const replies=await Promise.all([submit([0,null,2]),submit([0,null,2])]);
  expect(replies.map(r=>r.statusCode)).toEqual([200,200]);
  expect(replies[0].json().receipt).toEqual(replies[1].json().receipt);
  expect((await submit([0,1,2])).statusCode).toBe(409);
  expect((await db.query('SELECT score,revision FROM '+table)).rows[0]).toEqual({score:2,revision:1});
});
it('reconciles signed subscription renewals, older events and cancellation',async()=>{
  const developerId=randomUUID(), key=randomUUID(),sub='sub_'+randomUUID();
  vi.stubEnv('STRIPE_WEBHOOK_SECRET',key);
  await db.query("INSERT INTO _msb_developers(id,email,password_hash) VALUES ($1,$2,'disabled')",[developerId,developerId+'@example.invalid']);
  const send=async(type:string,created:number,status:string)=>{
    const stamp=Math.floor(Date.now()/1000);
    const payload=JSON.stringify({id:randomUUID(),type,created,data:{object:{subscription:sub,id:sub,mode:'subscription',
      payment_status:'paid',status,metadata:{developerId,planTier:'pro',product:'stackwire'}}}});
    const signature=createHmac('sha256',key).update(stamp+'.'+payload).digest('hex');
    const reply=await app.inject({method:'POST',url:'/v1/billing/stripe-webhook',payload,
      headers:{'content-type':'application/json','stripe-signature':'t='+stamp+',v1='+signature}});
    expect(reply.statusCode).toBe(200);
    return (await db.query('SELECT plan_tier FROM _msb_developers WHERE id=$1',[developerId])).rows[0].plan_tier;
  };
  const update='customer.subscription.updated';
  expect(await send(update,1,'active')).toBe('free');
  expect(await send('checkout.session.completed',2,'active')).toBe('pro');
  expect(await send(update,4,'unpaid')).toBe('free');
  expect(await send(update,3,'active')).toBe('free');
  expect(await send(update,5,'active')).toBe('pro');
  expect(await send('customer.subscription.deleted',6,'canceled')).toBe('free');
  expect(await send('checkout.session.completed',2,'active')).toBe('free');
});
