import {randomUUID} from 'node:crypto';
import {afterAll,afterEach,beforeAll,it,expect,vi} from 'vitest';
import {buildApp} from './app.js';
import {loadConfig} from './config.js';
import {applyBlueprintToProject} from './utils/blueprints.js';
import {writeArchive,readArchive} from './utils/archive.js';
import {saveProjectBackupSnapshot,restoreSnapshotIntoProject} from './routes/backups.js';
import {createClient} from '../../../packages/sdk/dist/index.js';

const adminSecret=randomUUID();
let app:any,db:any,p:any,second:any;
const api=(url:string,method='GET',payload?:any,key=p.anonKey,headers={})=>app.inject({url,method,payload,
  headers:{'x-api-key':key,...headers}});
const project=async()=> (await app.inject({url:'/v1/platform/projects',method:'POST',headers:{'x-admin-secret':adminSecret},
  payload:{name:'Reliability drill'}})).json().project;
beforeAll(async()=>{
  ({app,db}=await buildApp({inMemoryDb:true,logger:false,config:loadConfig({adminSecret,jwtSecret:randomUUID()})}));
  p=await project();second=await project();
  await applyBlueprintToProject(db,p.id,'lms');
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals()});
afterAll(async()=>{await app.close()});

it('keeps public reset responses generic and consumes a reset only once across concurrent requests',async()=>{
  const email=randomUUID()+'@example.invalid';
  const signup=await api('/v1/auth/signup','POST',{email,password:'fixture-pass'});
  const auth={authorization:'Bearer '+signup.json().accessToken};
  const reset=await api('/v1/auth/request-reset','POST',{email});
  expect(reset.json()).toEqual({sent:true});
  const token=(await api('/v1/auth/request-reset','POST',{email},p.serviceKey)).json().resetToken;
  const complete=()=>api('/v1/auth/reset-password','POST',{token,newPassword:'updated-fixture'});
  expect((await Promise.all([complete(),complete()])).map(r=>r.statusCode).sort()).toEqual([200,400]);
  expect((await api('/v1/auth/me','GET',undefined,p.anonKey,auth)).statusCode).toBe(401);
});

it('checks approved OAuth destination, browser binding, one-time state and audience with simulated Google',async()=>{
  const redirectTo='https://example.com/callback';
  vi.stubEnv('GOOGLE_CLIENT_ID','fixture').stubEnv('GOOGLE_CLIENT_SECRET','fixture');
  await api('/v1/auth/settings','PUT',{redirectUrls:[redirectTo],providersEnabled:{google:true,magic_link:true}},p.serviceKey);
  const start='/v1/auth/google?apiKey='+p.anonKey+'&redirectTo=';
  expect((await api(start+'https://example.invalid/other')).statusCode).toBe(400);
  expect((await api('/v1/auth/magic-link','POST',{email:'test@example.com',redirectTo:'https://example.invalid/other'})).statusCode).toBe(400);
  const response=await api(start+encodeURIComponent(redirectTo));
  const state=new URL(response.headers.location).searchParams.get('state');
  const cookie=response.headers['set-cookie'].split(';')[0];
  const callback='/v1/auth/google/callback?code=fixture&state='+state;
  expect((await api(callback)).statusCode).toBe(400);
  const profile={iss:'https://accounts.google.com',aud:'fixture',exp:Date.now()/1000+120,sub:'test',email_verified:true,email:'demo@example.invalid'};
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({id_token:'fixture'}))
    .mockResolvedValueOnce(Response.json(profile)).mockResolvedValueOnce(Response.json({...profile,aud:'other'})));
  const done=await api(callback,'GET',undefined,p.anonKey,{cookie});
  expect(done.headers.location.startsWith(redirectTo+'#accessToken=')).toBe(true);
  expect((await api(callback,'GET',undefined,p.anonKey,{cookie})).statusCode).toBe(400);
  expect((await api('/v1/auth/google/token','POST',{idToken:'fixture'})).statusCode).toBe(401);
});

it('accepts one competing device edit and restores an isolated snapshot',async()=>{
  const route='/v1/rest/courses';
  const row=(await api(route,'POST',{title:'Initial'},p.serviceKey)).json().data[0];
  const edit=(title:string)=>api(route+'?id=eq.'+row.id,'PATCH',{title},p.serviceKey,{'x-expected-updated-at':row.updated_at});
  const edits=await Promise.all([edit('Device A'),edit('Device B')]);
  expect(edits.map(r=>r.statusCode).sort()).toEqual([200,409]);
  const winner=edits.find(r=>r.statusCode===200).json().data[0];
  expect(edits.find(r=>r.statusCode===409).json().serverRow.title).toBe(winner.title);
  const saved=await saveProjectBackupSnapshot(db,p.id,'QA','manual');
  const snap=(await db.query('SELECT snapshot FROM _msb_backups WHERE id=$1',[saved!.id])).rows[0].snapshot;
  expect((await restoreSnapshotIntoProject(db,snap,second.id)).restoredRows).toBe(1);
  expect((await api(route,'GET',undefined,second.serviceKey)).json().data[0].title).toBe(winner.title);
});

it('prevents cached results and offline writes from masking HTTP denial and reuses the lost acknowledgement ID',async()=>{
  const mock=vi.fn().mockResolvedValueOnce(Response.json({data:[{title:'read'}]}))
    .mockResolvedValueOnce(Response.json({error:'Forbidden'},{status:403}))
    .mockResolvedValueOnce(Response.json({error:'Forbidden'},{status:403}))
    .mockRejectedValueOnce(new TypeError('Lost acknowledgement'))
    .mockResolvedValueOnce(Response.json({data:[],idempotentReplay:true}));
  const client=createClient('https://example.invalid',p.anonKey,{fetch:mock});
  await client.offline.enable();
  await client.from('courses').select('*');
  await expect(client.from('courses').select('*').execute()).rejects.toThrow('Forbidden');
  await expect(client.from('courses').insert({title:'denied'})).rejects.toThrow('Forbidden');
  expect(client.offline.getStatus().pendingCount).toBe(0);
  const queued=await client.from('courses').insert({title:'retry'});
  expect(queued.operationId).toBeTruthy();
  expect((await client.offline.sync()).synced).toBe(1);
  for(const index of [3,4]) expect(mock.mock.calls[index][1].headers['x-idempotency-key']).toBe(queued.operationId);
});

it('verifies the exact archive bytes and rejects damaged readback',async()=>{
  let object:any;
  const store:any={bucket:'fixture',client:{send:async(cmd:any)=>{
    if(cmd.input.Body){object=cmd.input;return {}}
    return {Metadata:object.Metadata,Body:{transformToByteArray:async()=>object.Body}};
  }}};
  await writeArchive(store,'key','{"demo":true}');
  expect(object.ServerSideEncryption).toBe('AES256');
  object.Body[1]^=1;
  await expect(readArchive(store,'key')).rejects.toThrow('readback');
});

it('reports only configured usage prices and restricts instance metrics',async()=>{
  const read=async()=> (await api('/v1/logs/stats','GET',undefined,p.serviceKey)).json().operations;
  expect((await read()).dailyEstimateInr).toBeNull();
  for (const rate of ['SMS','WHATSAPP','REQUEST_1K','STORAGE_GIB_MONTH']) vi.stubEnv('COST_'+rate+'_INR','1');
  expect((await read()).dailyEstimateInr).toBeGreaterThanOrEqual(0);
  expect((await api('/v1/platform/readiness')).statusCode).toBe(401);
  expect((await api('/v1/platform/readiness','GET',undefined,p.anonKey,{'x-admin-secret':adminSecret})).statusCode).toBe(200);
});

it('requires delivery for Studio reset and revokes existing Studio sessions after one successful reset',async()=>{
  const account={email:randomUUID()+'@example.invalid',password:'fixture-password'};
  const registered=await api('/v1/dev/signup','POST',account);
  expect(registered.json().verificationToken).toBeUndefined();
  const headers={authorization:'Bearer '+registered.json().token};
  const response=await api('/v1/dev/request-reset','POST',{email:account.email});
  expect(response.statusCode).toBe(503);
  expect(response.json().resetToken).toBeUndefined();
  const {createHash}=await import('node:crypto');
  const token=randomUUID();
  await db.query("UPDATE _msb_developers SET reset_token=$1,reset_token_expires=NOW()+interval '1 hour' WHERE email=$2",
    [createHash('sha256').update(token).digest('hex'),account.email]);
  const consume=()=>api('/v1/dev/reset-password','POST',{token,newPassword:'new-test-password'});
  expect((await Promise.all([consume(),consume()])).map(r=>r.statusCode).sort()).toEqual([200,400]);
  expect((await api('/v1/dev/me','GET',undefined,p.anonKey,headers)).statusCode).toBe(401);
});
