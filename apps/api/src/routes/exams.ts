import { randomUUID } from 'node:crypto';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/client.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';

const sheet = z.object({
  revision: z.number().int().nonnegative().max(2147483646),
  answers: z.array(z.number().int().min(0).max(25).nullable()).min(1).max(500),
  submit: z.boolean().default(false)
}).strict();

const key = z.array(z.number().int().min(0).max(25)).min(1).max(500);
const fields = 'id,exam_id,opens_at,deadline,answers,revision,updated_at,receipt,submitted_at';

type Submission={id:string;uid:string;answers:(number|null)[];revision:number;receipt:string};
type Pending={data:Submission;resolve:(row:unknown)=>void;reject:(error:unknown)=>void};
const allowedChoices=JSON.stringify(Array.from({length:26},(_,i)=>i));

// Combine only same-project final submissions received in one event-loop turn.
// Each attempt has its own owner, revision, receipt and deadline. Lock in UUID order.
function submissionWriter(db:DbClient) {
  const queues=new Map<string,Map<string,Pending>>();
  async function flush(table:string,batch:Map<string,Pending>) {
    if(queues.get(table)===batch) queues.delete(table);
    try {
      const result=await db.query<{id:string}>(`
        WITH input AS MATERIALIZED (
          SELECT * FROM jsonb_to_recordset($1::jsonb)
            AS i(id uuid,uid uuid,answers jsonb,revision int,receipt uuid)
        ), locked AS MATERIALIZED (
          SELECT a.id AS attempt_id,a.answer_key,i.answers AS sheet,i.receipt AS confirmation,
                 i.revision AS expected,i.uid
          FROM ${table} a JOIN input i ON i.id=a.id AND i.uid=a.user_id
          WHERE a.revision=i.revision AND a.receipt IS NULL
          ORDER BY a.id FOR UPDATE OF a
        )
        UPDATE ${table} a SET answers=l.sheet,revision=a.revision+1,receipt=l.confirmation,
          updated_at=clock_timestamp(),submitted_at=clock_timestamp(),
          score=(SELECT count(*)::int FROM jsonb_array_elements(l.answer_key)
            WITH ORDINALITY AS k(choice,pos) WHERE k.choice=(l.sheet -> (pos::int-1)))
        FROM locked l WHERE a.id=l.attempt_id AND a.user_id=l.uid AND a.revision=l.expected
          AND a.receipt IS NULL AND a.opens_at<=clock_timestamp() AND a.deadline>clock_timestamp()
          AND CASE WHEN jsonb_typeof(l.answer_key)='array' THEN
            jsonb_array_length(l.answer_key)=jsonb_array_length(l.sheet)
            AND l.answer_key <@ $2::jsonb ELSE false END
        RETURNING a.${fields.split(',').join(',a.')}`,
        [JSON.stringify(Array.from(batch.values(),entry=>entry.data)),allowedChoices]);
      const rows=new Map(result.rows.map(row=>[row.id,row]));
      batch.forEach((entry,id)=>entry.resolve(rows.get(id)));
    } catch(error) {batch.forEach(entry=>entry.reject(error))}
  }
  return (table:string,data:Submission)=>new Promise<unknown>((resolve,reject)=>{
    let batch=queues.get(table);
    if(!batch || batch.has(data.id) || batch.size>=64){
      const next=new Map<string,Pending>();
      queues.set(table,next);
      setImmediate(()=>void flush(table,next));
      batch=next;
    }
    batch.set(data.id,{data,resolve,reject});
  });
}

// A trusted server assigns an immutable answer key and time window to each candidate.
// Only the assigned user can resume. Keys and scores never appear in exam responses.
export function registerExamRoutes(app:FastifyInstance, db:DbClient, authenticate:preHandlerHookHandler) {
  const finalize=submissionWriter(db);
  app.route({
    method:['GET','PUT'], url:'/v1/cbt/attempts/:id', preHandler:authenticate,
    async handler(req,reply) {
      reply.header('Cache-Control','no-store');
      const id = z.string().uuid().safeParse((req.params as any).id);
      if (!id.success) return reply.code(400).send({error:'Invalid attempt ID'});
      const body = req.method==='PUT' ? sheet.safeParse(req.body) : null;
      if (body && !body.success) return reply.code(400).send({error:'Invalid answer sheet'});
      const table = quoteIdent(projectSchemaName(req.project!.id))+'.sw_exam_attempts';
      const ids = [id.data, req.authUser!.id];
      try {
        // Lock, check the window after lock acquisition, grade and persist in one round trip.
        // Recheck the revision under the lock so two submissions cannot both win.
        if (body?.data.submit) {
          const row=await finalize(table,{id:id.data.toLowerCase(),uid:ids[1],answers:body.data.answers,
            revision:body.data.revision,receipt:randomUUID()});
          if(row) return reply.send(row);
        } else if (body) {
          const {answers,revision}=body.data;
          const saved=await db.query(
            `WITH locked AS MATERIALIZED (
               SELECT id,answer_key FROM ${table}
               WHERE id=$1 AND user_id=$2 AND revision=$4 AND receipt IS NULL FOR UPDATE
             )
             UPDATE ${table} AS attempt SET answers=$3::jsonb, revision=revision+1,updated_at=clock_timestamp()
             FROM locked WHERE attempt.id=locked.id AND attempt.user_id=$2
               AND attempt.revision=$4 AND attempt.receipt IS NULL
               AND opens_at<=clock_timestamp() AND deadline>clock_timestamp()
               AND CASE WHEN jsonb_typeof(locked.answer_key)='array' THEN
                  jsonb_array_length(locked.answer_key)=jsonb_array_length($3::jsonb)
                  AND locked.answer_key <@ $5::jsonb ELSE false END
             RETURNING attempt.${fields.split(',').join(',attempt.')}`,
            [...ids,JSON.stringify(answers),revision,allowedChoices]);
          if (saved.rows.length) return reply.send(saved.rows[0]);
        }
        // Read-only resume, or classify a failed compare-and-set with a fresh snapshot.
        const current=(await db.query<any>(
          `SELECT ${fields},answer_key,clock_timestamp() AS server_time
           FROM ${table} WHERE id=$1 AND user_id=$2`,ids)).rows[0];
        if (!current) return reply.code(404).send({error:'Attempt unavailable'});
        const {answer_key,...safe}=current;
        const keys=key.safeParse(answer_key);
        if (!keys.success) return reply.code(409).send({error:'Invalid exam configuration'});
        if (!body) return reply.send({...safe,questionCount:keys.data.length});
        const {answers,revision,submit}=body.data;
        if (safe.receipt) {
          if (submit && JSON.stringify(answers)===JSON.stringify(safe.answers))
            return reply.send({...safe,replayed:true});
          return reply.code(409).send({error:'Already submitted'});
        }
        if (revision!==safe.revision) return reply.code(409).send({error:'Reload the latest answer sheet'});
        if (answers.length!==keys.data.length) return reply.code(400).send({error:'Wrong answer count'});
        return reply.code(409).send({error:'Outside the exam window'});
      } catch (err:any) {
        if (err.code==='42P01') return reply.code(404).send({error:'Apply the CBT blueprint first'});
        throw err;
      }
    }
  });
}
