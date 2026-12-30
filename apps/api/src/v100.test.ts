import { randomUUID } from 'node:crypto';
import {beforeAll,afterAll,afterEach,it,expect,vi} from 'vitest';
import {buildApp} from './app.js';
import {loadConfig} from './config.js';
import {applyBlueprintToProject} from './utils/blueprints.js';
import {restoreSnapshotIntoProject,saveProjectBackupSnapshot} from './routes/backups.js';
import {projectSchemaName} from './utils/identifiers.js';
import {OfflineManager,MemoryOfflineAdapter} from '../../../packages/sdk/dist/offline.js';

let app:any,db:any,p:any;
const adminSecret=randomUUID();
const call=(url:string,payload:any,headers:any={'x-api-key':p.anonKey},method='POST') =>
  app.inject({url,payload,headers,method});
const service=()=>({'x-api-key':p.serviceKey});
const configure=(smsProvider:string)=>call('/v1/auth/settings',{smsProvider,dltSenderId:'TESTQA',
  dltTemplateId:'test-template',providersEnabled:{sms_otp:true}},service(),'PUT');
const request=(phone:string)=>call('/v1/auth/otp/request',{phone});
beforeAll(async()=>{
  ({app,db}=await buildApp({inMemoryDb:true,logger:false,config:loadConfig({adminSecret,jwtSecret:randomUUID()})}));
  p=(await call('/v1/platform/projects',{name:'Reliability tests'},{'x-admin-secret':adminSecret})).json().project;
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()});
afterAll(async()=>{await app.close()});

it('reserves a single OTP concurrently and keeps an earlier valid code on provider failure',async()=>{
  vi.stubEnv('MSG91_AUTH_KEY','test').stubEnv('MSG91_OTP_VARIABLE','VAR1');
  expect((await configure('msg91')).json().settings.providerHealth.smsConfigured).toBe(true);
  const phone='+12025550101';
  const mock=vi.fn().mockResolvedValueOnce(Response.json({type:'success'}))
    .mockResolvedValueOnce(Response.json({type:'error'}));
  vi.stubGlobal('fetch',mock);
  const both=await Promise.all([request(phone),request(phone)]);
  expect(both.map(r=>r.statusCode).sort()).toEqual([200,429]);
  expect(mock).toHaveBeenCalledTimes(1);
  const recipient=JSON.parse(mock.mock.calls[0][1].body).recipients[0];
  expect(recipient.mobiles).toBe(phone.slice(1));
  expect(recipient.VAR1).toMatch(/^\d{6}$/);
  await db.query("UPDATE _msb_otp_challenges SET created_at=now()-interval '90 seconds' WHERE recipient=$1",[phone]);
  expect((await request(phone)).statusCode).toBe(502);
  const verify=()=>call('/v1/auth/otp/verify',{phone,code:recipient.VAR1});
  expect((await verify()).json().user.phoneVerified).toBe(true);
  expect((await verify()).statusCode).toBe(400);
});

it('rejects ambiguous contact and unavailable or failed phone providers',async()=>{
  vi.stubEnv('MSG91_AUTH_KEY','');
  expect((await configure('msg91')).json().settings.providerHealth.smsConfigured).toBe(false);
  expect((await request('9876543210')).statusCode).toBe(400);
  expect((await request('+12025550104')).statusCode).toBe(503);
  vi.stubEnv('MSG91_AUTH_KEY','test');
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(new Response('down',{status:503})).mockRejectedValueOnce(new Error('timeout')));
  expect((await request('+12025550105')).statusCode).toBe(502);
  expect((await request('+12025550106')).statusCode).toBe(502);
});

it('uses a WhatsApp authentication template and requires the MFA step for enrolled accounts',async()=>{
  vi.stubEnv('TWILIO_ACCOUNT_SID','ACtest').stubEnv('TWILIO_AUTH_TOKEN','dummy')
    .stubEnv('TWILIO_WHATSAPP_FROM','+12025550109').stubEnv('TWILIO_WHATSAPP_CONTENT_SID','HXtest');
  const phone='+12025550102';
  const mock=vi.fn().mockResolvedValueOnce(Response.json({sid:'SMtest',status:'queued'}))
    .mockResolvedValueOnce(Response.json({sid:'SMtest2',status:'accepted'}))
    .mockResolvedValueOnce(Response.json({sid:'SMtest3',status:'failed'}));
  vi.stubGlobal('fetch',mock);
  expect((await configure('whatsapp')).json().settings.providerHealth.smsConfigured).toBe(true);
  for (let i=0;i<2;i++) {
    expect((await request(phone)).statusCode).toBe(200);
    const data=new URLSearchParams(mock.mock.calls[i][1].body);
    expect(data.get('To')).toBe('whatsapp:'+phone);
    expect(data.get('ContentSid')).toBe('HXtest');
    expect(data.has('Body')).toBe(false);
    const code=JSON.parse(data.get('ContentVariables')!)['1'];
    const result=(await call('/v1/auth/otp/verify',{phone,code})).json();
    if (!i) {
      expect(result.accessToken).toBeTruthy();
      await db.query("UPDATE _msb_users SET mfa_enabled=true WHERE id=$1",[result.user.id]);
      await db.query("UPDATE _msb_otp_challenges SET created_at=now()-interval '90 seconds' WHERE recipient=$1",[phone]);
    } else {
      expect(result.mfaRequired).toBe(true);
      expect(result.accessToken).toBeUndefined();
    }
  }
  expect((await request('+12025550103')).statusCode).toBe(502);
});

it('preserves offline writes added during sync and cancels pending work on account change',async()=>{
  const adapter=new MemoryOfflineAdapter();
  let finish:any;
  const manager=new OfflineManager({executeOperation:()=>new Promise(resolve=>finish=resolve)},adapter);
  await manager.enable({namespace:'A'});
  await manager.enqueue({kind:'insert',table:'tasks'});
  const run=manager.sync();
  await manager.enqueue({kind:'insert',table:'tasks'});
  finish({ok:true});
  expect((await run).remaining).toBe(1);
  const old=manager.sync();
  manager.setNamespace('B');
  finish({ok:false});
  await old;
  await manager.enable();
  expect(manager.getPendingOperations()).toHaveLength(0);
  expect(await adapter.loadQueue('A')).toHaveLength(1);
});

it('commits a repeated REST insert once, rejects changed payload and detects snapshot damage',async()=>{
  for(const slug of ['lms','dating','store','erp','classifieds','cbt']) expect(await applyBlueprintToProject(db,p.id,slug)).toBeTruthy();
  const add=(title:string)=>call('/v1/rest/courses',{title},{...service(),'x-idempotency-key':'one'});
  const writes=await Promise.all([add('course'),add('course')]);
  expect(writes.map(r=>r.statusCode)).toEqual([201,201]);
  expect(writes.filter(r=>r.json().idempotentReplay)).toHaveLength(1);
  expect((await add('other')).statusCode).toBe(409);
  const saved=await saveProjectBackupSnapshot(db,p.id,'check','manual');
  const snap=(await db.query('SELECT snapshot FROM _msb_backups WHERE id=$1',[saved!.id])).rows[0].snapshot;
  expect(snap.data.courses).toHaveLength(1);
  expect((await restoreSnapshotIntoProject(db,snap,p.id)).restoredRows).toBe(0);
  snap.data.courses[0].title='changed';
  await expect(restoreSnapshotIntoProject(db,snap,p.id)).rejects.toThrow(/checksum/);
});

it('rejects stale edits, late submissions and access by another candidate',async()=>{
  const auth=async()=>{
    const r=await call('/v1/auth/signup',{email:randomUUID()+'@example.com',password:'test-pass-1234'});
    return {id:r.json().user.id,headers:{'x-api-key':p.anonKey,authorization:'Bearer '+r.json().accessToken}};
  };
  const a=await auth(),b=await auth();
  const table=projectSchemaName(p.id)+'.sw_exam_attempts';
  const id=randomUUID();
  await db.query(`INSERT INTO ${table}(id,user_id,exam_id,opens_at,deadline,answer_key,revision)
    VALUES ($1,$2,$3,now(),now()+interval '5 min','[0]',0)`,[id,a.id,randomUUID()]);
  const put=(user:any,revision:number)=>call('/v1/cbt/attempts/'+id,{answers:[0],revision},user.headers,'PUT');
  expect((await put(b,0)).statusCode).toBe(404);
  expect((await Promise.all([put(a,0),put(a,0)])).map(r=>r.statusCode).sort()).toEqual([200,409]);
  await db.query(`UPDATE ${table} SET deadline=now()-interval '1 minute'`);
  expect((await put(a,1)).statusCode).toBe(409);
});

it('keeps provider receipts service-only and filters the Twilio response',async()=>{
  const sid='SM'+'a'.repeat(32);
  vi.stubEnv('TWILIO_ACCOUNT_SID','ACtest').stubEnv('TWILIO_AUTH_TOKEN','dummy')
    .stubEnv('TWILIO_WHATSAPP_FROM','+12025550109').stubEnv('TWILIO_WHATSAPP_CONTENT_SID','HXtest');
  await configure('whatsapp');
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({sid,status:'queued'}))
    .mockResolvedValueOnce(Response.json({sid,status:'delivered',body:'private',to:'private'})));
  const {challengeId}=(await request('+12025550107')).json();
  const url='/v1/auth/otp/'+challengeId+'/delivery';
  expect((await call(url,undefined,undefined,'GET')).statusCode).toBe(403);
  const receipt=await call(url,undefined,service(),'GET');
  expect(receipt.json()).toEqual({provider:'whatsapp',providerReference:sid,acceptance:'sent',carrierStatus:'delivered'});
});
