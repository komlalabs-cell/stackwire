import { it, expect } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { randomUUID,createHmac } from 'node:crypto';

it('restricts origins and shares authentication budgets while separating trusted relay clients', async()=>{
  const config=loadConfig({adminSecret:randomUUID(),jwtSecret:randomUUID()});
  const {app,db}=await buildApp({config,inMemoryDb:true,logger:false});
  try {
    const allowed='https://electioncontrol.vercel.app';
    for(const origin of [allowed,'https://unlisted.example']){
      const r=await app.inject({url:'/health',headers:{origin}});
      expect(r.headers['access-control-allow-origin']).toBe(origin===allowed?allowed:undefined);
    }
    const p=(await app.inject({method:'POST',url:'/v1/platform/projects',headers:{'x-admin-secret':config.adminSecret},payload:{name:'Isolated QA'}})).json().project;
    const attempt=(client:string)=> {
      const value=client.repeat(64)+'.'+Date.now();
      const mac=createHmac('sha256',p.serviceKey).update('sw-client:'+value).digest('hex');
      return app.inject({method:'POST',url:'/v1/auth/otp/request',headers:{'x-api-key':p.anonKey,'x-sw-client':value+'.'+mac},payload:{}});
    };
    await attempt('a');
    await db.query('UPDATE _msb_request_windows SET hits=1000');
    expect((await attempt('a')).statusCode).toBe(429);
    expect((await attempt('b')).statusCode).not.toBe(429);
  }finally{await app.close()}
},30000);
