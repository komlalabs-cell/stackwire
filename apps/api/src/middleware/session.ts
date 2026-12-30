import type { DbClient } from '../db/client.js';
import type { FastifyRequest } from 'fastify';

interface SessionKey { uid:string; pid:string; sid:string }
export interface Profile {
  id:string; project_id:string; email:string; phone:string; role:string;
  metadata:Record<string,unknown>; email_verified:boolean; phone_verified:boolean;
  provider:string; mfa_enabled:boolean; is_disabled:boolean; created_at:string;
  last_login_at:string|null;
}
type Result = Profile & { idx:number; valid:boolean };
type Pending = { key:SessionKey; accept:(row:Result|undefined)=>void; fail:(e:unknown)=>void };
export const profiles = new WeakMap<FastifyRequest,Profile>();

// Each slot is tied to its own project, user AND session. Dispatch in batches
// of at most 128. Never retain tokens or user details across requests.
export function sessionReader(db:DbClient) {
  let queue:Pending[]=[];
  async function flush(batch:Pending[]) {
    try {
      const input=batch.map(({key},idx)=>({...key,idx}));
      const {rows}=await db.query<Result>(`
        SELECT k.idx,u.id,u.project_id,u.email,u.phone,u.role,u.metadata,
               u.email_verified,u.phone_verified,u.provider,u.is_disabled,
               u.last_login_at,u.created_at,u.mfa_enabled,
               (s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>NOW()
                AND (NOT p.single_device_auth OR u.active_session_id=s.id::text)) AS valid
        FROM jsonb_to_recordset($1::jsonb) k(idx int,uid uuid,pid uuid,sid uuid)
        JOIN _msb_projects p ON p.id=k.pid
        JOIN _msb_users u ON u.project_id=k.pid AND u.id=k.uid
        LEFT JOIN _msb_auth_sessions s ON s.project_id=k.pid AND s.user_id=k.uid AND s.id=k.sid
      `,[JSON.stringify(input)]);
      const byIndex=new Map(rows.map(r=>[r.idx,r]));
      batch.forEach((item,i)=>item.accept(byIndex.get(i)));
    }catch(e){batch.forEach(item=>item.fail(e))}
  }
  return (key:SessionKey)=>new Promise<Result|undefined>((accept,fail)=>{
    const batch=queue;
    batch.push({key,accept,fail});
    if(batch.length===1)setImmediate(()=>{
      if(queue===batch)queue=[];
      void flush(batch);
    });
    if(batch.length===128)queue=[];
  });
}
