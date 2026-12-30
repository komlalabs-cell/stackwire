// Synthetic public channel, no network or external database.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../apps/api/dist/app.js';
import {loadConfig} from '../apps/api/dist/config.js';
assert(process.env.NODE_ENV==='test' && !process.env.DATABASE_URL && !process.env.VERCEL);
const adminSecret=randomUUID(),jwtSecret=randomUUID();
const {app}=await buildApp({config:loadConfig({adminSecret,jwtSecret}),inMemoryDb:true,logger:false});
try {
  const p=(await app.inject({method:'POST',url:'/v1/platform/projects',headers:{'x-admin-secret':adminSecret},payload:{name:'Local synthetic chat'}})).json().project;
  const headers={'x-api-key':p.anonKey};
  const deadline=Date.now()+60000;
  let cursor=0,total=0;
  do {
    const batch=await Promise.all(Array.from({length:12},(_,i)=>app.inject({method:'POST',url:'/v1/realtime/publish',
      headers,payload:{channel:'lobby',event:'test',payload:{index:total+i}}})));
    const remaining=new Set(batch.map(r=>{assert.equal(r.statusCode,201);return r.json().message.id}));
    assert.equal(remaining.size,12);
    // Reconnect with small pages, starting strictly after the last acknowledged cursor.
    while (remaining.size) {
      const res=await app.inject({method:'GET',headers,url:'/v1/realtime/messages?channel=lobby&limit=5&after='+cursor});
      assert.equal(res.statusCode,200);
      const {messages,nextCursor}=res.json();
      assert(messages.length);
      for (const m of messages) {
        assert(m.seq>cursor && remaining.delete(m.id));
        cursor=m.seq;
        total++;
      }
      assert.equal(cursor,nextCursor);
    }
    await new Promise(resolve=>setTimeout(resolve,100));
  } while(Date.now()<deadline);
  console.log('60s chat replay verified',total,'messages');
} finally {await app.close()}
