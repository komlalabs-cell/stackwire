import {getCanonicalWebUrl} from '../utils/release.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { verifyToken } from '../utils/crypto.js';

interface BillingSettings {
  brand_name: string;
  stripe_secret_key: string;
  stripe_webhook_secret: string;
  stripe_pro_price_id: string;
}

export function registerBillingRoutes(
  app: FastifyInstance,
  db: DbClient,
  config: AppConfig
) {
  app.post('/v1/billing/stripe-checkout', async (request, reply) => {
    const auth = request.headers.authorization;
    if (!auth?.startsWith('Bearer ')) {
      return reply.code(401).send({ error: 'Missing developer Bearer token' });
    }
    let devId = '';
    let devEmail = '';
    try {
      const decoded = verifyToken(auth.slice(7).trim(), config.jwtSecret);
      if (decoded.projectId !== '__platform_dev__' || decoded.type!=='access' ||
          !(await db.query("SELECT id FROM _msb_developers WHERE id=$1 AND session_epoch=$2",[decoded.sub,decoded.sid??''])).rows.length) {
        return reply.code(401).send({ error: 'Invalid developer token' });
      }
      devId = decoded.sub;
      devEmail = decoded.email;
    } catch {
      return reply.code(401).send({ error: 'Invalid or expired developer token' });
    }

    const sRes = await db.query<BillingSettings>(
      `SELECT brand_name, stripe_secret_key, stripe_pro_price_id, stripe_webhook_secret FROM _msb_site_settings WHERE id = 1`
    );
    const settings = sRes.rows[0];
    const stripeKey = process.env.STRIPE_SECRET_KEY || settings?.stripe_secret_key || '';
    if (!stripeKey || !(process.env.STRIPE_WEBHOOK_SECRET || settings?.stripe_webhook_secret)) {
      return reply.code(503).send({error:'Checkout requires billing and webhook configuration'});
    }
    const {planTier='pro'}=(request.body??{}) as {planTier?:string};
    if (!['pro','custom'].includes(planTier)) return reply.code(400).send({error:'Invalid plan'});
    const cancelUrl=getCanonicalWebUrl()+'/dashboard';
    const successUrl=cancelUrl+'?upgraded=1';

    const unitAmountCents = planTier === 'custom' ? 4900 : 1900; // $19/mo Pro or $49/mo Custom
    const params = new URLSearchParams({
      mode: 'subscription',
      success_url: successUrl,
      cancel_url: cancelUrl,
      customer_email: devEmail,
      'metadata[developerId]': devId,
      'metadata[planTier]': planTier,
      'subscription_data[metadata][developerId]': devId,
      'subscription_data[metadata][planTier]': planTier,
      'subscription_data[metadata][product]': 'stackwire',
    });

    if (planTier === 'pro' && settings?.stripe_pro_price_id) {
      params.set('line_items[0][price]', settings.stripe_pro_price_id);
      params.set('line_items[0][quantity]', '1');
    } else {
      params.set('line_items[0][price_data][currency]', 'usd');
      params.set('line_items[0][price_data][unit_amount]', String(unitAmountCents));
      params.set('line_items[0][price_data][recurring][interval]', 'month');
      params.set(
        'line_items[0][price_data][product_data][name]',
        `${settings?.brand_name ?? 'Stackwire'} ${planTier.toUpperCase()} Plan`
      );
      params.set('line_items[0][quantity]', '1');
    }

    const stripeResp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',signal:AbortSignal.timeout(10000),redirect:'error',
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params,
    });

    if (!stripeResp.ok) {
      return reply.code(502).send({ error: 'Payment provider rejected checkout' });
    }
    const session = (await stripeResp.json()) as { id: string; url: string };
    return reply.send({ sessionId: session.id, url: session.url });
  });

  // Parse raw bytes only inside this plugin. Signature verification must precede JSON parsing.
  app.register(async scope=>{
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json',{parseAs:'buffer',bodyLimit:1024*1024},(_req,body,done)=>done(null,body));
    scope.post('/v1/billing/stripe-webhook',async (request,reply)=>{
      const key=process.env.STRIPE_WEBHOOK_SECRET || (await db.query<BillingSettings>(
        'SELECT stripe_webhook_secret FROM _msb_site_settings WHERE id=1')).rows[0]?.stripe_webhook_secret;
      if (!key) return reply.code(503).send({error:'Billing verification is not configured'});
      const parts=String(request.headers['stripe-signature']??'').split(',').map(v=>v.trim());
      const stamp=parts.find(v=>v.startsWith('t='))?.slice(2)??'';
      if (!Buffer.isBuffer(request.body) || !/^\d+$/.test(stamp) || Math.abs(Date.now()/1000-Number(stamp))>300)
        return reply.code(400).send({error:'Invalid webhook timestamp or payload'});
      const signature=createHmac('sha256',key).update(stamp+'.').update(request.body).digest();
      if (!parts.some(v=>/^v1=[a-f0-9]{64}$/.test(v) && timingSafeEqual(Buffer.from(v.slice(3),'hex'),signature)))
        return reply.code(400).send({error:'Invalid webhook signature'});
      let event;
      try {event=JSON.parse(request.body.toString('utf8'));} catch {return reply.code(400).send({error:'Invalid event'});}
      const checkout=event?.data?.object;
      const paid=['checkout.session.completed','checkout.session.async_payment_succeeded'].includes(event?.type)
        && checkout?.payment_status==='paid' && checkout.mode==='subscription';
      const lifecycle=['customer.subscription.updated','customer.subscription.deleted'].includes(event?.type)
        && checkout?.metadata?.product==='stackwire';
      if (paid || lifecycle) {
        const {developerId,planTier}=checkout.metadata??{};
        const sub=paid?checkout.subscription:checkout.id;
        const state=paid?'active':event.type==='customer.subscription.deleted'?'canceled':checkout.status;
        if (typeof event.id!=='string' || !event.id || typeof developerId!=='string' ||
            !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(developerId) ||
            !['pro','custom'].includes(planTier) || typeof sub!=='string' || !sub.startsWith('sub_') ||
            !Number.isSafeInteger(event.created) || typeof state!=='string')
          return reply.code(400).send({error:'Invalid subscription metadata'});
        await db.transaction(async tx=>{
          const fresh=await tx.query('INSERT INTO _msb_payment_receipts(event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id',[event.id]);
          if (!fresh.rows.length) return;
          const developer=await tx.query('SELECT id FROM _msb_developers WHERE id=$1 FOR UPDATE',[developerId]);
          if(!developer.rows.length) return;
          // A late paid event cannot revive a deleted subscription. Each subscription
          // needs proof of a paid checkout before it can confer any entitlement.
          const record=await tx.query<{paid:boolean}>(`
            INSERT INTO _msb_subscriptions AS s(subscription_id,developer_id,tier,paid,state,event_time)
            VALUES ($1,$2,$3,$4,$5,$6)
            ON CONFLICT(subscription_id) DO UPDATE SET
              paid=s.paid OR excluded.paid,
              state=CASE WHEN s.state='canceled' OR excluded.state='canceled' THEN 'canceled'
                         WHEN excluded.event_time>s.event_time OR
                           (excluded.event_time=s.event_time AND NOT excluded.paid)
                         THEN excluded.state ELSE s.state END,
              event_time=greatest(s.event_time,excluded.event_time)
            WHERE s.developer_id=excluded.developer_id AND s.tier=excluded.tier
            RETURNING paid`,[sub,developerId,planTier,paid,state,event.created]);
          if(!record.rows[0]?.paid) return;
          const plans=await tx.query<{tier:string}>(`
            SELECT tier FROM _msb_subscriptions WHERE developer_id=$1 AND paid
             AND state IN ('active','trialing','past_due')
             ORDER BY (tier='custom') DESC LIMIT 1`,[developerId]);
          const tier=plans.rows[0]?.tier??'free';
          await tx.query('UPDATE _msb_developers SET plan_tier=$1 WHERE id=$2',[tier,developerId]);
          await tx.query('UPDATE _msb_projects SET plan_tier=$1 WHERE developer_id=$2',[tier,developerId]);
        });
      }
      return reply.send({received:true});
    });
  });
}
