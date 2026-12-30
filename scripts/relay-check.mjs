import {strict as assert} from 'node:assert';
import {createRequire} from 'node:module';
import {randomUUID,createHmac} from 'node:crypto';
import {schoolRelayFetch} from '../packages/sdk/dist/server.js';

for(const factory of [schoolRelayFetch,createRequire(import.meta.url)('../packages/sdk/dist/cjs/server.cjs').schoolRelayFetch]){
  const key='msb_service_'+randomUUID(), id=randomUUID(), origin='https://school.invalid';
  const send=factory(origin,key,id,async (r,options)=>{
    assert.equal(options.redirect,'error');
    const value=r.headers.get('x-sw-client');
    assert(!value.includes(key) && !value.includes(id));
    const [client,ts,signature]=value.split('.');
    assert.equal(signature,createHmac('sha256',key).update('sw-client:'+client+'.'+ts).digest('hex'));
    return new Response(client);
  });
  const options={headers:{'x-api-key':'msb_anon_test','x-sw-client':'ignored'}};
  const path=origin+'/v1/auth/login';
  assert.equal(await (await send(path,options)).text(),await (await send(path,options)).text());
  await assert.rejects(send('https://other.invalid/v1/auth/login',options));
  await assert.rejects(send(path));
}
console.log('ESM and CommonJS relay checks passed');
