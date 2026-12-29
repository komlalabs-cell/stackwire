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
const historySchema = z.object({ channel: channelSchema, limit: z.coerce.number().int().min(1).max(200).default(50) });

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

  // HTTP Realtime Publish (works on both VPS and Serverless hosts like Vercel!)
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

      const res = await db.query(
        `INSERT INTO _msb_realtime_messages (id, project_id, channel, event, sender_id, payload)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING id, channel, event, sender_id, payload, created_at`,
        [id, projectId, channel, event, senderId, JSON.stringify(payload)]
      );

      hub.broadcast(projectId, channel, {
        type: 'broadcast',
        id,
        channel,
        event,
        senderId,
        payload,
      });

      return reply.code(201).send({ message: res.rows[0] });
    }
  );

  app.get(
    '/v1/realtime/messages',
    { preHandler: requireProjectKey },
    async (request, reply) => {
      const parsed = historySchema.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid channel or message limit' });
      const { channel, limit } = parsed.data;
      if (!(await canAccessRoom(request.project!.id, channel, request.authUser?.id))) {
        return reply.code(403).send({ error: 'Private room membership required' });
      }
      const res = await db.query(
        `SELECT id, channel, event, sender_id, payload, created_at
         FROM _msb_realtime_messages
         WHERE project_id = $1 AND channel = $2
         ORDER BY created_at DESC, id DESC
         LIMIT $3`,
        [request.project!.id, channel, limit]
      );
      return reply.send({ messages: res.rows.reverse() });
    }
  );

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
      const { signalType, targetUserId = '', data = {} } = (request.body ?? {}) as {
        signalType?: string;
        targetUserId?: string;
        data?: unknown;
      };
      if (!signalType) {
        return reply.code(400).send({ error: 'signalType is required' });
      }
      const channel = `call:${room}`;
      const id = randomUUID();
      const senderId = request.authUser?.id ?? 'anonymous';
      const payload = { signalType, targetUserId, data };

      await db.query(
        `INSERT INTO _msb_realtime_messages (id, project_id, channel, event, sender_id, payload)
         VALUES ($1, $2, $3, 'webrtc_signal', $4, $5::jsonb)`,
        [id, request.project!.id, channel, senderId, JSON.stringify(payload)]
      );

      hub.broadcast(request.project!.id, channel, {
        type: 'webrtc_signal',
        room,
        senderId,
        ...payload,
      });

      return reply.send({ sent: true, channel });
    }
  );
}
