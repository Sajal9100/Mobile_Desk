import type { Server as HttpServer } from 'node:http';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { Server, type DefaultEventsMap, type Socket } from 'socket.io';
import { ConfigService } from '../../../common/config/config.service.js';
import { PrismaService } from '../../../common/database/prisma.service.js';
import { LOGGER } from '../../../common/logger.module.js';
import { AuditService } from '../../audit/audit.service.js';
import { DeviceStatusService } from '../../devices/device-status.service.js';
import { UserStatusService } from '../../users/user-status.service.js';
import { PresenceService } from '../presence.service.js';
import { deviceRoom, userRoom } from '../rooms.js';
import { TicketStore } from '../ticket.store.js';
import { allowRequest, createHandshakeMiddleware } from './handshake.js';
import { INBOUND_EVENTS, parsePingArgs } from './inbound-events.js';
import { SocketLimits } from './socket-limits.js';

type SocketData = { actor: { userId: string; deviceId: string } };
type IoServer = Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;
type IoSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

/**
 * Socket.IO options. The websocket is the only transport (no long-polling fallback, so every
 * connection is a plain upgrade the load balancer can see). 64 KB is the socket buffer: the zod
 * limits of each event (SDP 16 KB, candidate 1 KB) are the real policy; the buffer only has to be
 * larger than the biggest legitimate message plus its envelope (docs/DECISIONS.md A10).
 */
export const SOCKET_OPTIONS = {
  transports: ['websocket'],
  maxHttpBufferSize: 65_536,
  pingInterval: 20_000,
  pingTimeout: 20_000,
  serveClient: false,
} as const;

/** Why the server dropped a socket itself. Goes to the audit log. */
type DropReason = 'event_flood' | 'too_many_violations';

/**
 * The Socket.IO server of the realtime process.
 *
 * It owns the connection lifecycle: handshake (ticket), rooms, presence, heartbeat, and the limits
 * on what a socket may send. It knows no business events yet; Phase 4 and 5 register theirs.
 *
 * Several realtime instances can run side by side: the Redis adapter joins their rooms, so an event
 * or a forced disconnect addressed to a room reaches the socket wherever it lives.
 */
@Injectable()
export class RealtimeGateway implements OnApplicationBootstrap, OnModuleDestroy {
  private io: IoServer | undefined;
  private adapterClients: Redis[] = [];
  /** Connection tasks in flight, so shutdown can wait for them (they never reject). */
  private readonly inFlight = new Set<Promise<void>>();
  private lastRedisLogAt = 0;

  constructor(
    @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(TicketStore) private readonly tickets: TicketStore,
    @Inject(DeviceStatusService) private readonly devices: DeviceStatusService,
    @Inject(UserStatusService) private readonly users: UserStatusService,
    @Inject(PresenceService) private readonly presence: PresenceService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onApplicationBootstrap(): void {
    // Socket.IO shares the HTTP server of the Fastify app, so /health and /ready stay on the same
    // port; engine.io hands every request that is not its own back to Fastify.
    const httpServer = this.adapterHost.httpAdapter.getHttpServer() as HttpServer;

    const { publisher, subscriber } = this.newAdapterClients();
    this.adapterClients = [publisher, subscriber];

    const io: IoServer = new Server(httpServer, {
      ...SOCKET_OPTIONS,
      transports: [...SOCKET_OPTIONS.transports],
      adapter: createAdapter(publisher, subscriber),
      allowRequest,
    });

    const handshake = createHandshakeMiddleware({
      tickets: this.tickets,
      devices: this.devices,
      users: this.users,
      logger: this.logger,
    });
    io.use((socket, next) => {
      void handshake(socket, next);
    });
    io.on('connection', (socket) => this.onConnection(socket));
    this.io = io;
  }

  async onModuleDestroy(): Promise<void> {
    this.io?.disconnectSockets(true);
    this.io?.engine.close();
    // The disconnect handlers clean up presence; give them a moment before Redis goes away.
    await Promise.race([
      Promise.allSettled([...this.inFlight]),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    // `quit` waits for a reply, which never comes when Redis is down: do not hang the shutdown.
    await Promise.allSettled(
      this.adapterClients.map(async (client) => {
        await Promise.race([
          client.quit().catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 1_000)),
        ]);
        client.disconnect();
      }),
    );
  }

  /** How many sockets this instance holds (tests and, later, metrics). */
  localSocketCount(): number {
    return this.io?.of('/').sockets.size ?? 0;
  }

  // ---------------------------------------------------------------------------- connection

  private onConnection(socket: IoSocket): void {
    const limits = new SocketLimits();
    // The handlers below are registered NOW, synchronously: a packet that arrives while the slower
    // setup is still running would otherwise find no listener and be lost. They wait for `ready`.
    const ready = this.track(this.initialise(socket));

    socket.onAny((event: string) => {
      if (socket.disconnected) return;
      if (!limits.allowEvent()) {
        this.drop(socket, 'event_flood');
        return;
      }
      if (!INBOUND_EVENTS.has(event) && !limits.allowViolation()) {
        this.drop(socket, 'too_many_violations');
      }
    });

    socket.on('ping', (...args: unknown[]) => {
      void this.track(this.onPing(socket, ready, limits, args));
    });

    socket.on('disconnect', () => {
      void this.track(this.onDisconnect(socket, ready));
    });
  }

  /** Rooms, presence, `lastSeenAt`, and one status check AFTER joining. Resolves to "usable". */
  private async initialise(socket: IoSocket): Promise<boolean> {
    const actor = socket.data.actor;
    try {
      await socket.join([userRoom(actor.userId), deviceRoom(actor.deviceId)]);
      const { cameOnline } = await this.presence.markConnected(actor, socket.id);
      await this.touchLastSeen(actor.deviceId);

      // The handshake checked the device before the socket existed. A removal that committed in
      // between has also published its disconnect, possibly before this socket was in the room, so
      // look once more now that it is. (The removal clears the cached status before it publishes.)
      if (!(await this.stillAllowed(actor))) {
        socket.disconnect(true);
        return false;
      }
      if (cameOnline) this.announce(actor, true);
      return true;
    } catch (error) {
      this.logger.warn({ name: (error as Error).name }, 'socket setup failed, closing it');
      socket.disconnect(true);
      return false;
    }
  }

  /** The heartbeat: keeps the device online and re-checks that it is still allowed to be. */
  private async onPing(
    socket: IoSocket,
    ready: Promise<boolean>,
    limits: SocketLimits,
    args: readonly unknown[],
  ): Promise<void> {
    if (!(await ready) || socket.disconnected) return;

    const parsed = parsePingArgs(args);
    if (!parsed.ok) {
      if (!limits.allowViolation()) this.drop(socket, 'too_many_violations');
      return;
    }

    const actor = socket.data.actor;
    try {
      const { cameOnline } = await this.presence.heartbeat(actor, socket.id);
      // Every heartbeat asks again, from a status cache of at most 60 s: a disconnect that never
      // arrived (Redis blip, a restarted instance) is caught within about 80 s.
      if (!(await this.stillAllowed(actor))) {
        socket.disconnect(true);
        return;
      }
      if (cameOnline) this.announce(actor, true);
      parsed.ack?.();
    } catch (error) {
      // Fail closed: the app reconnects with a new ticket, which needs Redis and Postgres anyway.
      this.logger.warn({ name: (error as Error).name }, 'heartbeat failed, closing the socket');
      socket.disconnect(true);
    }
  }

  private async onDisconnect(socket: IoSocket, ready: Promise<boolean>): Promise<void> {
    await ready;
    const actor = socket.data.actor;
    try {
      const { wentOffline } = await this.presence.markDisconnected(actor.deviceId, socket.id);
      if (wentOffline) {
        await this.touchLastSeen(actor.deviceId);
        this.announce(actor, false);
      }
    } catch (error) {
      // Presence expires on its own within 60 s; nothing else to do.
      this.logger.warn({ name: (error as Error).name }, 'presence cleanup failed');
    }
  }

  // ---------------------------------------------------------------------------- helpers

  private async stillAllowed(actor: SocketData['actor']): Promise<boolean> {
    const [deviceActive, userActive] = await Promise.all([
      this.devices.isActive(actor.deviceId),
      this.users.isActive(actor.userId),
    ]);
    return deviceActive && userActive;
  }

  /** `device:presence` goes to every socket of the user (all their devices). */
  private announce(actor: SocketData['actor'], online: boolean): void {
    this.io?.to(userRoom(actor.userId)).emit('device:presence', {
      deviceId: actor.deviceId,
      online,
    });
  }

  private async touchLastSeen(deviceId: string): Promise<void> {
    try {
      await this.prisma.device.updateMany({
        where: { id: deviceId },
        data: { lastSeenAt: new Date() },
      });
    } catch (error) {
      // Cosmetic: a missed timestamp must not close a healthy socket.
      this.logger.warn({ name: (error as Error).name }, 'could not update lastSeenAt');
    }
  }

  private drop(socket: IoSocket, reason: DropReason): void {
    const actor = socket.data.actor;
    this.audit.record('realtime_flood_disconnect', {
      userId: actor.userId,
      deviceId: actor.deviceId,
      reason,
    });
    socket.disconnect(true);
  }

  private track(task: Promise<boolean>): Promise<boolean>;
  private track(task: Promise<void>): Promise<void>;
  private track<T>(task: Promise<T>): Promise<T> {
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight.add(settled);
    void settled.finally(() => this.inFlight.delete(settled));
    return task;
  }

  /**
   * The two connections of the Redis adapter.
   *
   * The adapter publishes without waiting for or handling the result, so a failed publish would be
   * an unhandled rejection, which ends the process. The publisher therefore fails fast (no offline
   * queue: nothing piles up in memory during an outage) and its `publish` is marked handled. What
   * a lost publish costs is only a missed event or presence hint: the app refetches the device
   * list on every reconnect, and a lost disconnect is caught by the next heartbeat.
   *
   * The subscriber keeps ioredis's defaults: it must reconnect and subscribe again on its own.
   */
  private newAdapterClients(): { publisher: Redis; subscriber: Redis } {
    const url = this.config.get('REDIS_URL');
    const publisher = new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    const subscriber = new Redis(url);
    for (const client of [publisher, subscriber]) {
      // An unhandled 'error' event would end the process.
      client.on('error', (error: NodeJS.ErrnoException) => this.logRedisError(error));
    }

    const publish = publisher.publish.bind(publisher);
    publisher.publish = (...args: Parameters<Redis['publish']>) => {
      const published = publish(...args);
      published.catch(() => undefined);
      return published;
    };

    return { publisher, subscriber };
  }

  /** At most one line every 10 s while Redis is down; the error code only, never a URL. */
  private logRedisError(error: NodeJS.ErrnoException): void {
    const now = Date.now();
    if (now - this.lastRedisLogAt < 10_000) return;
    this.lastRedisLogAt = now;
    this.logger.warn({ code: error.code ?? 'unknown' }, 'realtime redis connection error');
  }
}
