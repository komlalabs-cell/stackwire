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
        // Lock, check the window after lock acquisition, grade and persist in one round trip.
        // Recheck the revision under the lock so two submissions cannot both win.
        if (body) {
          const {answers,revision,submit} = body.data;
          const saved = await db.query(
            `WITH locked AS MATERIALIZED (
               SELECT id,answer_key FROM ${table}
               WHERE id=$1 AND user_id=$2 AND revision=$4 AND receipt IS NULL FOR UPDATE
             )
             UPDATE ${table} AS attempt SET answers=$3::jsonb, revision=revision+1,
               updated_at=clock_timestamp(), receipt=$5::uuid,
               submitted_at=CASE WHEN $5::uuid IS NOT NULL THEN clock_timestamp() END,
               score=CASE WHEN $5::uuid IS NOT NULL THEN
                 (SELECT count(*)::int FROM jsonb_array_elements(locked.answer_key)
                   WITH ORDINALITY AS k(choice,pos) WHERE k.choice=($3::jsonb -> (pos::int-1))) END
             FROM locked WHERE attempt.id=locked.id AND attempt.user_id=$2
               AND attempt.revision=$4 AND attempt.receipt IS NULL
               AND opens_at<=clock_timestamp() AND deadline>clock_timestamp()
               AND CASE WHEN jsonb_typeof(locked.answer_key)='array' THEN
                  jsonb_array_length(locked.answer_key)=jsonb_array_length($3::jsonb)
                  AND locked.answer_key <@ '[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25]'::jsonb
                 ELSE false END
             RETURNING attempt.${fields.split(',').join(',attempt.')}`,
            [...ids,JSON.stringify(answers),revision,submit?randomUUID():null]);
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
