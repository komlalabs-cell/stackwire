import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DbClient } from '../db/client.js';
import type { ProjectRecord } from '../types.js';

const privatePrefix = 'private:';
const channelSchema = z.string().trim().min(1).max(180);
const roomSchema = z.object({ userIds: z.array(z.string().uuid()).min(2).max(100) });
const messageSchema = z.object({
  channel: channelSchema,
  event: z.string().min(1).max(100).default('message'),
  payload: z.unknown().default({}),
});
const historySchema = z.object({
  channel: channelSchema,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: z.coerce.number().int().min(0).optional(),
});
const presenceSchema = z.object({
  channel: channelSchema,
  clientId: z.string().trim().min(1).max(120),
  state: z.record(z.unknown()).default({}),
});

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (raw: unknown) => void): void;
  on(event: 'close', listener: () => void): void;
}

interface ClientEntry {
  socket: SocketLike;
  projectId: string;
  channels: Set<string>;
  service: boolean;
}

export class RealtimeHub {
  private clients = new Set<ClientEntry>();

  addClient(socket: SocketLike, projectId: string, initialChannels: string[] = ['*'], service = false) {
    const entry: ClientEntry = {
      socket,
      projectId,
      channels: new Set(initialChannels),
      service,
    };
    this.clients.add(entry);

    socket.on('message', (raw: unknown) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          channel?: string;
          event?: string;
          payload?: unknown;
        };

        if (msg.type === 'ping') {
          socket.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          return;
        }
        if (typeof msg.channel !== 'string' || msg.channel.startsWith(privatePrefix)) return;
        if (msg.type === 'subscribe' && msg.channel) {
          entry.channels.add(msg.channel);
          socket.send(JSON.stringify({ type: 'subscribed', channel: msg.channel }));
        } else if (msg.type === 'unsubscribe' && msg.channel) {
          entry.channels.delete(msg.channel);
        } else if (msg.type === 'broadcast' && msg.channel) {
          this.broadcast(projectId, msg.channel, {
            type: 'broadcast',
            channel: msg.channel,
            event: msg.event ?? 'message',
            payload: msg.payload ?? null,
          });
        }
      } catch {
        // Ignore malformed JSON frames
      }
    });

    socket.on('close', () => {
      this.clients.delete(entry);
    });
  }

  broadcast(projectId: string, channel: string, data: unknown, serviceOnly = false) {
    if (channel.startsWith(privatePrefix)) return;
    const serialized = JSON.stringify(data);
    for (const client of this.clients) {
      if (client.projectId !== projectId) continue;
      if (serviceOnly && !client.service) continue;
      if (!client.channels.has(channel) && !client.channels.has('*')) continue;
      if (client.socket.readyState === 1) {
        client.socket.send(serialized);
      }
    }
  }

  getActiveClientCount(projectId?: string): number {
    if (!projectId) return this.clients.size;
    let count = 0;
    for (const c of this.clients) if (c.projectId === projectId) count++;
    return count;
  }
}

export function registerRealtimeRoutes(
  app: FastifyInstance,
  db: DbClient,
  hub: RealtimeHub,
  requireProjectKey?: (req: any, rep: any) => Promise<unknown>
) {
  app.get('/v1/realtime', { websocket: true }, async (socket, request) => {
    const query = (request.query ?? {}) as { apiKey?: string; channel?: string };
    const apiKey =
      query.apiKey ??
      (request.headers['x-api-key'] as string | undefined) ??
      (request.headers['apikey'] as string | undefined);

    if (!apiKey) {
      socket.close(4001, 'Missing apiKey');
      return;
    }

    const res = await db.query<ProjectRecord>(
      `SELECT id, service_key FROM _msb_projects WHERE anon_key = $1 OR service_key = $1 LIMIT 1`,
      [apiKey]
    );
    if (!res.rows[0]) {
      socket.close(4001, 'Invalid apiKey');
      return;
    }

    const channels = query.channel ? [query.channel] : ['*'];
    if (channels.some((channel) => channel.startsWith(privatePrefix))) {
      socket.close(4003, 'Private room messages are available through authenticated HTTP');
      return;
    }
    hub.addClient(socket as unknown as SocketLike, res.rows[0].id, channels, apiKey === res.rows[0].service_key);
    socket.send(
      JSON.stringify({
        type: 'connected',
        transport: 'websocket',
        projectId: res.rows[0].id,
        channels,
      })
    );
  });

  if (!requireProjectKey) return;

  async function canAccessRoom(projectId: string, channel: string, userId?: string) {
    if (!channel.startsWith(privatePrefix)) return true;
    const room = z.string().uuid().safeParse(channel.slice(privatePrefix.length));
    if (!room.success || !userId) return false;
    const membership = await db.query(
      `SELECT 1 FROM _msb_private_room_members WHERE project_id = $1 AND room_id = $2 AND user_id = $3`,
      [projectId, room.data, userId]
    );
    return membership.rows.length > 0;
  }

  app.post('/v1/realtime/rooms', { preHandler: requireProjectKey }, async (request, reply) => {
    if (request.keyRole !== 'service') return reply.code(403).send({ error: 'Service key required' });
    const parsed = roomSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Provide between 2 and 100 project user IDs' });
    const userIds = [...new Set(parsed.data.userIds.map((id) => id.toLowerCase()))];
    if (userIds.length < 2) return reply.code(400).send({ error: 'A room needs at least two distinct members' });
    const roomId = randomUUID();
    const projectId = request.project!.id;
    const created = await db.transaction(async (tx) => {
      const members = await tx.query(
        `SELECT id FROM _msb_users WHERE project_id = $1 AND id = ANY($2::uuid[]) FOR KEY SHARE`,
        [projectId, userIds]
      );
      if (members.rows.length !== userIds.length) return false;
      await tx.query(
        `INSERT INTO _msb_private_room_members (project_id, room_id, user_id)
         SELECT $1, $2, member FROM unnest($3::uuid[]) AS members(member)`,
        [projectId, roomId, userIds]
      );
      return true;
    });
    if (!created) return reply.code(400).send({ error: 'All room members must belong to this project' });
    return reply.code(201).send({ room: { id: roomId, channel: `${privatePrefix}${roomId}` } });
  });

  // Distributed HTTP Realtime Publish (persisted to Postgres outbox + local WS broadcast)
  app.post(
    '/v1/realtime/publish',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const parsed = messageSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid channel or event' });
      const { channel, event, payload } = parsed.data;
      const id = randomUUID();
      const projectId = request.project!.id;
      if (!(await canAccessRoom(projectId, channel, request.authUser?.id))) {
        return reply.code(403).send({ error: 'Private room membership required' });
      }
      const senderId = request.authUser?.id ?? 'anonymous';

      const res = await db.transaction(async tx => {
        // Serialize sequence allocation in each channel, so a poll cannot skip a late commit.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[projectId+':'+channel]);
      return tx.query<{
        id: string;
        seq: string | number;
        channel: string;
        event: string;
        sender_id: string;
        payload: unknown;
        created_at: string;
      }>(
        `INSERT INTO _msb_realtime_messages (id, project_id, channel, event, sender_id, payload)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING id, seq, channel, event, sender_id, payload, created_at`,
        [id, projectId, channel, event, senderId, JSON.stringify(payload)]
      );
      });
      const msg = res.rows[0];

      hub.broadcast(projectId, channel, {
        type: 'broadcast',
        id: msg.id,
        seq: Number(msg.seq),
        channel,
        event,
        senderId,
        payload,
        created_at: msg.created_at,
      });

      return reply.code(201).send({
        message: { ...msg, seq: Number(msg.seq) },
        cursor: Number(msg.seq),
      });
    }
  );

  // Cursor-based message fetch & missed-event replay across instances
  app.get(
    '/v1/realtime/messages',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const parsed = historySchema.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid channel or message limit' });
      const { channel, limit, after } = parsed.data;
      if (!(await canAccessRoom(request.project!.id, channel, request.authUser?.id))) {
        return reply.code(403).send({ error: 'Private room membership required' });
      }

      let rows: Array<any>;
      if (after !== undefined) {
        const res = await db.query(
          `SELECT id, seq, channel, event, sender_id, payload, created_at
           FROM _msb_realtime_messages
           WHERE project_id = $1 AND channel = $2 AND seq > $3
           ORDER BY seq ASC
           LIMIT $4`,
          [request.project!.id, channel, after, limit]
        );
        rows = res.rows.map((r: any) => ({ ...r, seq: Number(r.seq) }));
      } else {
        const res = await db.query(
          `SELECT id, seq, channel, event, sender_id, payload, created_at
           FROM _msb_realtime_messages
           WHERE project_id = $1 AND channel = $2
           ORDER BY seq DESC
           LIMIT $3`,
          [request.project!.id, channel, limit]
        );
        rows = res.rows.reverse().map((r: any) => ({ ...r, seq: Number(r.seq) }));
      }

      const nextCursor = rows.length > 0 ? rows[rows.length - 1].seq : (after ?? 0);
      return reply.send({ messages: rows, nextCursor });
    }
  );

  // Server-Sent Events (SSE) Distributed Stream (works across Vercel/serverless instances via DB outbox cursor)
  app.get('/v1/realtime/stream', async (request, reply) => {
    const query = (request.query ?? {}) as {
      apiKey?: string;
      channel?: string;
      after?: string;
      maxDurationMs?: string;
    };
    const apiKey =
      query.apiKey ??
      (request.headers['x-api-key'] as string | undefined) ??
      (request.headers['apikey'] as string | undefined);
    const channel = (query.channel ?? '').trim();
    if (!apiKey || !channel) {
      return reply.code(400).send({ error: 'apiKey and channel query parameters are required' });
    }
    if (channel.startsWith(privatePrefix)) {
      return reply.code(403).send({ error: 'Use authenticated polling for private rooms' });
    }

    const projRes = await db.query<{ id: string }>(
      `SELECT id FROM _msb_projects WHERE anon_key = $1 OR service_key = $1 LIMIT 1`,
      [apiKey]
    );
    const project = projRes.rows[0];
    if (!project) return reply.code(401).send({ error: 'Invalid apiKey' });

    const lastEventId = Number(request.headers['last-event-id'] ?? query.after ?? 0);
    let cursor = Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId : 0;
    const maxDurationMs = Math.min(Math.max(Number(query.maxDurationMs ?? 25000), 1000), 55000);

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    reply.raw.write(`event: connected\ndata: ${JSON.stringify({ transport: 'sse', channel, cursor })}\n\n`);

    let closed = false;
    const startedAt = Date.now();
    request.raw.on('close', () => {
      closed = true;
    });

    while (!closed && Date.now() - startedAt < maxDurationMs) {
      const res = await db.query<any>(
        `SELECT id, seq, channel, event, sender_id, payload, created_at
         FROM _msb_realtime_messages
         WHERE project_id = $1 AND channel = $2 AND seq > $3
         ORDER BY seq ASC
         LIMIT 50`,
        [project.id, channel, cursor]
      );
      for (const r of res.rows) {
        const seqNum = Number(r.seq);
        cursor = Math.max(cursor, seqNum);
        const msg = { ...r, seq: seqNum };
        reply.raw.write(`id: ${seqNum}\nevent: message\ndata: ${JSON.stringify(msg)}\n\n`);
      }
      if (closed) break;
      reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
    if (!closed) {
      reply.raw.write(`event: reconnect\ndata: ${JSON.stringify({ cursor })}\n\n`);
      reply.raw.end();
    }
    return reply;
  });

  // Distributed Presence (Online Status & Typing Indicators across instances)
  app.post('/v1/realtime/presence', { preHandler: requireProjectKey }, async (request, reply) => {
    const parsed = presenceSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'channel and clientId required' });
    const { channel, clientId, state } = parsed.data;
    await db.query(
      `INSERT INTO _msb_realtime_presence (project_id, channel, client_id, user_id, state, last_seen_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
       ON CONFLICT (project_id, channel, client_id)
       DO UPDATE SET state = EXCLUDED.state, user_id = EXCLUDED.user_id, last_seen_at = NOW()`,
      [request.project!.id, channel, clientId, request.authUser?.id ?? '', JSON.stringify(state)]
    );
    return reply.send({ ok: true, channel, clientId });
  });

  app.get('/v1/realtime/presence', { preHandler: requireProjectKey }, async (request, reply) => {
    const { channel = '' } = (request.query ?? {}) as { channel?: string };
    if (!channel) return reply.code(400).send({ error: 'channel is required' });
    const res = await db.query(
      `SELECT client_id, user_id, state, last_seen_at
       FROM _msb_realtime_presence
       WHERE project_id = $1 AND channel = $2 AND last_seen_at > NOW() - INTERVAL '60 seconds'
       ORDER BY last_seen_at DESC`,
      [request.project!.id, channel]
    );
    return reply.send({ channel, presence: res.rows });
  });

  // WebRTC Call Rooms & Signaling
  app.post(
    '/v1/calls/rooms',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const { name = 'mentorship-room', type = 'video' } = (request.body ?? {}) as {
        name?: string;
        type?: 'audio' | 'video';
      };
      const roomId = `${name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${randomUUID().slice(0, 6)}`;
      return reply.code(201).send({
        room: {
          id: roomId,
          type,
          channel: `call:${roomId}`,
          iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
        },
      });
    }
  );

  app.post(
    '/v1/calls/rooms/:room/signal',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const { room } = request.params as { room: string };
      const { signalType, data, targetUserId = '' } = (request.body ?? {}) as {
        signalType?: string;
        data?: unknown;
        targetUserId?: string;
      };
      if (!signalType) {
        return reply.code(400).send({ error: 'signalType is required (offer, answer, ice-candidate, hangup)' });
      }
      const channel = `call:${room}`;
      const senderId = request.authUser?.id ?? 'anonymous';
      hub.broadcast(request.project!.id, channel, {
        type: 'call_signal',
        room,
        signalType,
        senderId,
        targetUserId,
        data,
      });
      return reply.send({ sent: true, room, signalType });
    }
  );
}

