import {randomUUID} from 'node:crypto';
import {expect,it,afterEach,vi} from 'vitest';
import {buildApp} from './app.js';
import {loadConfig} from './config.js';

afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs()});
async function setup(){
 const config=loadConfig({adminSecret:randomUUID(),jwtSecret:randomUUID(),resendApiKey:''});
 const {app,db}=await buildApp({config,logger:false,inMemoryDb:true});
 const call=(url:string,token='',payload?:unknown,method=payload?'POST':'GET')=>app.inject({
   method:method as 'GET'|'POST'|'PATCH',url:'/v1/dev/'+url,headers:{authorization:'Bearer '+token},payload:payload as any});
 const signup=async()=> (await call('signup','',{email:randomUUID()+'@example.invalid',password:randomUUID()})).json();
 return {app,db,call,signup,config};
}
it('lists every owned project, persists categorization and preserves categories on rename',async()=>{
 const {app,call,signup}=await setup();
 try{
  const a=(await signup()).token,b=(await signup()).token;
  const first=(await call('projects',a,{name:'Old app'})).json().project;
  expect(first.category).toBe('Uncategorized');
  const second=(await call('projects',a,{name:'Client site',category:'Store'})).json().project;
  expect((await call('projects/'+first.id,b,{category:'Other'},'PATCH')).statusCode).toBe(404);
  expect((await call('projects/'+first.id,a,{category:'Local business'},'PATCH')).json().project.name).toBe('Old app');
  expect((await call('projects/'+first.id,a,{name:'Renamed'},'PATCH')).json().project.category).toBe('Local business');
  const projects=(await call('projects',a)).json().projects;
  expect(projects.map((p:any)=>p.category)).toEqual(['Store','Local business']);
  expect(projects[0].id).toBe(second.id);
  expect((await call('projects',b)).json().projects).toEqual([]);
  expect((await call('projects',a,{name:'  '})).statusCode).toBe(400);
  expect((await call('projects',a,{name:'Third'})).statusCode).toBe(201);
  expect((await call('projects',a,{name:'Fourth'})).statusCode).toBe(402);
 }finally{await app.close()}
});
it('reports missing mail setup, preserves valid links on failure and consumes a confirmation once',async()=>{
 const {app,db,call,signup,config}=await setup();
 try{
  const send=vi.fn().mockResolvedValueOnce(new Response('{}',{status:200})).mockResolvedValueOnce(new Response('{}',{status:403}));
  vi.stubGlobal('fetch',send);
  const account=await signup();
  expect(account.developer.verificationAvailable).toBe(false);
  const resend=()=>call('resend-verification',account.token,undefined,'POST');
  expect((await resend()).statusCode).toBe(503);
  expect(send).not.toHaveBeenCalled();
  config.resendApiKey='simulated';vi.stubEnv('RESEND_FROM_EMAIL','test@example.invalid');
  const result=await resend();
  expect(result.json()).toEqual({sent:true});
  const code=JSON.parse(send.mock.calls[0][1].body).text.match(/#verifyToken=([0-9a-f]{40})/)[1];
  expect((await resend()).statusCode).toBe(429);
  await db.exec('UPDATE _msb_developers SET verification_requested_at=NULL');
  expect((await resend()).statusCode).toBe(502);
  const verify=()=>call('verify-email','',{token:code});
  expect((await verify()).json().developer.emailVerified).toBe(true);
  expect((await verify()).statusCode).toBe(400);
  expect((await resend()).json().alreadyVerified).toBe(true);
 }finally{await app.close()}
});
