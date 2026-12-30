import {createHmac} from 'node:crypto';

// Server only. The ID must come from a trusted school session or admission record.
// Never forward a browser-supplied identifier or expose the service key in a client bundle.
export function schoolRelayFetch(apiOrigin:string, serviceKey:string, enrollmentId:string, send:typeof fetch=fetch):typeof fetch {
  const origin=new URL(apiOrigin);
  if(typeof window!=='undefined' || origin.protocol!=='https:' || origin.username || origin.password ||
    !serviceKey.startsWith('msb_service_') || !enrollmentId.trim()) throw Error('Invalid school relay configuration');
  const sign=(value:string)=>createHmac('sha256',serviceKey).update(value).digest('hex');
  const student=sign('enrollment:'+enrollmentId);
  return async(input,init)=>{
    const request=new Request(input,init);
    const url=new URL(request.url);
    if(url.origin!==origin.origin || !url.pathname.startsWith('/v1/') ||
      !request.headers.get('x-api-key')?.startsWith('msb_anon_')) throw Error('Only project API requests can use the school relay');
    const value=student+'.'+Date.now();
    request.headers.set('x-sw-client',value+'.'+sign('sw-client:'+value));
    return send(request,{redirect:'error'});
  };
}
