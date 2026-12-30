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

// A trusted server assigns an immutable answer key and time window to each candidate.
// Only the assigned user can resume. Keys and scores never appear in exam responses.
export function registerExamRoutes(app:FastifyInstance, db:DbClient, authenticate:preHandlerHookHandler) {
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
        const result = await db.transaction(async tx => {
          const current = (await tx.query<any>(
            `SELECT ${fields}, answer_key,clock_timestamp() AS server_time
             FROM ${table} WHERE id=$1 AND user_id=$2 FOR UPDATE`,ids)).rows[0];
          if (!current) return {status:404,value:{error:'Attempt unavailable'}};
          const {answer_key,...safe} = current;
          const keys = key.safeParse(answer_key);
          if (!keys.success) return {status:409,value:{error:'Invalid exam configuration'}};
          if (!body) return {status:200,value:{...safe,questionCount:keys.data.length}};
          const {answers,revision,submit} = body.data;
          if (safe.receipt) {
            if (submit && JSON.stringify(answers)===JSON.stringify(safe.answers))
              return {status:200,value:{...safe,replayed:true}};
            return {status:409,value:{error:'Already submitted'}};
          }
          if (revision !== safe.revision) return {status:409,value:{error:'Reload the latest answer sheet'}};
          if (answers.length !== keys.data.length) return {status:400,value:{error:'Wrong answer count'}};
          const score = submit ? keys.data.filter((v,i)=>v===answers[i]).length : null;
          const saved = await tx.query(
            `UPDATE ${table} SET answers=$3::jsonb,revision=revision+1,updated_at=clock_timestamp(),
              score=$4, receipt=$5,submitted_at=CASE WHEN $5::uuid IS NULL THEN NULL ELSE clock_timestamp() END
              WHERE id=$1 AND user_id=$2 AND opens_at<=clock_timestamp() AND deadline>clock_timestamp()
              RETURNING ${fields}`,[...ids,JSON.stringify(answers),score,submit?randomUUID():null]);
          return saved.rows[0] ? {status:200,value:saved.rows[0]} : {status:409,value:{error:'Outside the exam window'}};
        });
        return reply.code(result.status).send(result.value);
      } catch (err:any) {
        if (err.code==='42P01') return reply.code(404).send({error:'Apply the CBT blueprint first'});
        throw err;
      }
    }
  });
}
