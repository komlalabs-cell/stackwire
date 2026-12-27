import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/client.js';
import { projectSchemaName, quoteIdent } from '../utils/identifiers.js';

export type AiProvider = 'anthropic' | 'openai' | 'gemini';

interface AiSettingsRow {
  brand_name: string;
  tagline: string;
  support_email: string;
  ai_provider: AiProvider;
  ai_model: string;
  ai_api_key: string;
}

const assistSchema = z.object({
  prompt: z.string().min(3).max(4000),
  projectId: z.string().uuid().optional(),
  executeSql: z.boolean().optional().default(false),
  provider: z.enum(['anthropic', 'openai', 'gemini']).optional(),
  model: z.string().optional(),
  apiKey: z.string().optional(),
});

const chatSchema = z.object({
  message: z.string().min(1).max(2000),
});

async function callLlmProvider(opts: {
  provider: AiProvider;
  model: string;
  apiKey: string;
  systemPrompt: string;
  userPrompt: string;
}): Promise<string> {
  const { provider, model, apiKey, systemPrompt, userPrompt } = opts;

  if (provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: model || 'claude-3-5-sonnet-latest',
        max_tokens: 1500,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic error (${res.status}): ${await res.text()}`);
    const json = (await res.json()) as { content?: Array<{ text?: string }> };
    return json.content?.[0]?.text ?? '';
  }

  if (provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: model || 'gpt-4o',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`OpenAI error (${res.status}): ${await res.text()}`);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return json.choices?.[0]?.message?.content ?? '';
  }

  // Google Gemini
  const geminiModel = model || 'gemini-2.0-flash';
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      geminiModel
    )}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      }),
    }
  );
  if (!res.ok) throw new Error(`Gemini error (${res.status}): ${await res.text()}`);
  const json = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  return json.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
}

function extractSqlBlock(text: string): string {
  const match = text.match(/```sql\s*([\s\S]*?)```/i);
  return (match ? match[1] : text).trim();
}

export function registerAiRoutes(
  app: FastifyInstance,
  db: DbClient,
  requireAdminSecret: (req: any, rep: any) => Promise<unknown>
) {
  app.post('/v1/ai/assist', { preHandler: requireAdminSecret }, async (request, reply) => {
    const parsed = assistSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation failed', details: parsed.error.flatten() });
    }

    const sRes = await db.query<AiSettingsRow>(
      `SELECT brand_name, tagline, support_email, ai_provider, ai_model, ai_api_key FROM _msb_site_settings WHERE id = 1`
    );
    const settings = sRes.rows[0];
    const provider = parsed.data.provider ?? settings?.ai_provider ?? 'gemini';
    const model = parsed.data.model ?? settings?.ai_model ?? 'gemini-2.0-flash';
    const apiKey = parsed.data.apiKey ?? settings?.ai_api_key ?? '';

    if (!apiKey) {
      return reply.code(400).send({
        error:
          'No AI API key configured. Add your Anthropic, OpenAI, or Gemini API key in Studio Settings first.',
      });
    }

    const systemPrompt =
      'You are a PostgreSQL & Backend Architect for My Super Base. Return clean, valid PostgreSQL DDL/SQL inside a ```sql ... ``` code block followed by a brief explanation. Use UUID primary keys (DEFAULT gen_random_uuid()) and TIMESTAMPTZ columns.';

    const replyText = await callLlmProvider({
      provider,
      model,
      apiKey,
      systemPrompt,
      userPrompt: parsed.data.prompt,
    });

    const sql = extractSqlBlock(replyText);
    let executed = false;
    let executionResult: unknown = null;

    if (parsed.data.executeSql && parsed.data.projectId && sql) {
      const schemaIdent = quoteIdent(projectSchemaName(parsed.data.projectId), 'schema');
      await db.exec(`SET search_path TO ${schemaIdent}, public`);
      try {
        await db.exec(sql);
        executed = true;
        executionResult = { ok: true };
      } finally {
        await db.exec(`SET search_path TO public`).catch(() => {});
      }
    }

    return reply.send({
      provider,
      model,
      reply: replyText,
      sql,
      executed,
      executionResult,
    });
  });

  // Public Storefront AI Message Reply
  app.post('/v1/ai/chat', async (request, reply) => {
    const parsed = chatSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Message is required' });
    }

    const sRes = await db.query<AiSettingsRow>(
      `SELECT brand_name, tagline, support_email, ai_provider, ai_model, ai_api_key FROM _msb_site_settings WHERE id = 1`
    );
    const settings = sRes.rows[0];
    const prodRes = await db.query<{
      name: string;
      category: string;
      price: number;
      price_aud: number;
      description: string;
    }>(`SELECT name, category, price, price_aud, description FROM _msb_products WHERE is_active = TRUE`);

    const catalogText = prodRes.rows
      .map((p) => `- ${p.name} (${p.category}): A$${p.price_aud} / ₹${p.price} — ${p.description}`)
      .join('\n');

    const knowledgeBase = `
About ${settings?.brand_name ?? 'Stackwire'}:
- Philosophy: Everyone can build websites and apps today. Stackwire handles the boring backend work — security headers, rate limiting, access policies (RLS), SEO-ready setup, PostgreSQL databases, user auth, backups, file storage, and payment flows — at an affordable rate so creators can focus on design and the creative work they love.
- 9 One-Click Backend Blueprints:
  1. lms (Coaching LMS & CBT Exams: courses, lessons, enrollments, exams, submissions)
  2. erp (Business & School ERP: students, staff, invoices, attendance, inventory)
  3. store (E-Commerce & Classifieds: catalog items, orders, reviews)
  4. chat (Realtime Chat & Messaging: rooms, messages)
  5. quiz (18+ Weekly Election/Campaign Quiz: rounds, MCQ images, locked answer keys, participants, submissions)
  6. booking (Appointments & Booking: services, providers, appointments)
  7. crm (Sales CRM & Tickets: leads, support tickets)
  8. blog (Blog, News & CMS: posts, comments, subscribers)
  9. restaurant (Menu & Delivery Orders: menu items, food orders)
- AI Plugin & Developer Endpoints: /v1/mcp (MCP server), /v1/mcp/manifest, /.well-known/ai-plugin.json, /v1/openapi.json, /llms.txt. Works with Antigravity, Cursor, Claude Desktop, Codex, ChatGPT, and Gemini.
- Security: scrypt salted password hashing, private (service_only) default for new tables, RLS policy editor, HSTS & security headers, 20 req/min brute-force auth rate limit, automated daily backup snapshots (rolling 7 days) with 1-click Restore.
- Pricing:
  - Free Starter: $0/mo (3 projects, 14-day inactivity window, 500 MB DB, 1 GB storage, AI MCP)
  - Pro Plan: $19/mo (unlimited projects, never pauses, daily backups, priority AI)
  - Custom / Dedicated: $49+/mo (dedicated VPS/cloud cluster, white-label Studio)
- Payments: India (UPI & QR with UTR confirmation), Australia (PayID to bank account), and Stripe.
- Live Hosting note: Runs on Vercel + Neon Postgres. For heavy instant WebSocket chat at scale, apps/api includes a Dockerfile for VPS / Railway / Hostinger KVM VPS.
- Honest note: Stackwire is an Early Access / Beta developer & business backend platform built for vibe coders, small businesses, and agencies.
`.trim();

    if (!settings?.ai_api_key) {
      const q = parsed.data.message.toLowerCase();
      let answer = `Welcome to ${settings?.brand_name ?? 'Stackwire'}! Everyone can build today — we handle the boring backend work (security, SEO, databases, auth, backups, payments) so you can focus on design.\n\nWe include 9 one-click blueprints: LMS & CBT, ERP, Store/Classifieds, Chat, Weekly Quiz (18+), Booking, CRM, Blog/CMS, and Restaurant Delivery.`;
      if (q.includes('price') || q.includes('cost') || q.includes('plan') || q.includes('free')) {
        answer = `Plans: Free Starter is $0/mo (3 projects, 14-day window). Pro is $19/mo (unlimited projects, never pauses, daily backups). Custom/Dedicated starts at $49+/mo. We also offer AU PayID and India UPI/QR payments on storefront orders.\n\nServices:\n${catalogText}`;
      } else if (q.includes('security') || q.includes('safe') || q.includes('hack')) {
        answer = `Security is handled out of the box: salted scrypt password hashing, new tables default to Private (service_only), editable RLS policies, HSTS & security headers, brute-force rate limiting on auth routes, and rolling 7-day backup snapshots with 1-click Restore.`;
      } else if (q.includes('ai') || q.includes('mcp') || q.includes('plugin') || q.includes('cursor') || q.includes('claude')) {
        answer = `Yes! Stackwire works with Antigravity, Cursor, Claude Desktop, Codex, ChatGPT, and Gemini via /v1/mcp, /v1/mcp/manifest, /.well-known/ai-plugin.json, /v1/openapi.json, and /llms.txt. AI agents can even launch full backends using the apply_blueprint tool.`;
      } else if (q.includes('lms') || q.includes('quiz') || q.includes('erp') || q.includes('chat')) {
        answer = `Yes! You can launch ready-made Postgres backends in 1 click from Studio: Coaching LMS & CBT, Weekly 18+ Election Quiz (locked answer keys), Business/School ERP, Realtime Chat, Store/Classifieds, Booking, CRM, Blog/CMS, and Menu & Delivery.`;
      } else if (q.includes('seo') || q.includes('domain') || q.includes('host')) {
        answer = `We offer domains, DNS configuration, SEO & digital marketing, custom web design, and cloud hosting. Stackwire runs fast on Vercel + Neon Postgres, and includes a Dockerfile for VPS / Railway when you need heavy persistent WebSockets.`;
      }
      return reply.send({ mode: 'knowledge-base', reply: answer });
    }

    const replyText = await callLlmProvider({
      provider: settings.ai_provider,
      model: settings.ai_model,
      apiKey: settings.ai_api_key,
      systemPrompt: `You are a calm, honest, human-sounding assistant for ${settings.brand_name} (${settings.tagline}). Answer concisely in plain English. Do NOT mention competitor brand names.\n\n${knowledgeBase}\n\nLive Catalog:\n${catalogText}\nSupport email: ${settings.support_email}.`,
      userPrompt: parsed.data.message,
    });

    return reply.send({ mode: settings.ai_provider, reply: replyText });
  });

  // AI Email Auto-Reply (drafts & optionally sends via Resend)
  app.post('/v1/ai/reply-email', { preHandler: requireAdminSecret }, async (request, reply) => {
    const { toEmail, subject = 'Re: Your Inquiry', incomingMessage = '', send = false } =
      (request.body ?? {}) as {
        toEmail?: string;
        subject?: string;
        incomingMessage?: string;
        send?: boolean;
      };
    if (!incomingMessage.trim()) {
      return reply.code(400).send({ error: 'incomingMessage is required' });
    }

    const sRes = await db.query<AiSettingsRow>(
      `SELECT brand_name, tagline, support_email, ai_provider, ai_model, ai_api_key FROM _msb_site_settings WHERE id = 1`
    );
    const settings = sRes.rows[0];
    let draft = `Hello,\n\nThank you for contacting ${settings?.brand_name ?? 'NexaCloud IT'}. We have received your message and our team will assist you shortly.\n\nBest regards,\n${settings?.brand_name ?? 'NexaCloud IT'} Support`;

    if (settings?.ai_api_key) {
      draft = await callLlmProvider({
        provider: settings.ai_provider,
        model: settings.ai_model,
        apiKey: settings.ai_api_key,
        systemPrompt: `Write a polite, concise customer support email reply on behalf of ${settings.brand_name} (${settings.support_email}).`,
        userPrompt: `Subject: ${subject}\nCustomer message: ${incomingMessage}`,
      });
    }

    let emailSent = false;
    if (send && toEmail && process.env.RESEND_API_KEY) {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'onboarding@resend.dev',
          to: toEmail,
          subject,
          text: draft,
        }),
      });
      emailSent = r.ok;
    }

    return reply.send({ draft, emailSent });
  });
}
