import { setTimeout as delay } from 'node:timers/promises';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { io, type Socket } from 'socket.io-client';
import { configureHttpApp, createFastifyAdapter } from '../../../src/bootstrap.js';
import { getRuntimeConfig } from '../../../src/common/config/config.service.js';
import { LOGGER } from '../../../src/common/logger.module.js';
import { RealtimeGateway } from '../../../src/modules/realtime/gateway/realtime.gateway.js';
import { RealtimeModule } from '../../../src/realtime.module.js';
import { waitForRedisReady, type Stack } from './stack.js';

/**
 * A real realtime process in the test's own event loop: the production `RealtimeModule` listening
 * on a free port, sharing the stack's Postgres and Redis. Start two of them to test what crosses
 * instances (presence, forced disconnects).
 */
export type RealtimeNode = {
  app: NestFastifyApplication;
  gateway: RealtimeGateway;
  /** `http://127.0.0.1:<port>`. */
  url: string;
  close: () => Promise<void>;
};

export async function startRealtimeNode(stack: Stack): Promise<RealtimeNode> {
  const config = getRuntimeConfig();
  const moduleRef = await Test.createTestingModule({ imports: [RealtimeModule] })
    .overrideProvider(LOGGER)
    .useValue(stack.logger)
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(
    createFastifyAdapter(stack.logger, { trustProxy: config.TRUST_PROXY }),
  );
  configureHttpApp(app, config, stack.logger);
  await app.listen(0, '127.0.0.1');
  await waitForRedisReady(app);

  const address = app.getHttpServer().address();
  if (address === null || typeof address === 'string') throw new Error('no listening port');
  return {
    app,
    gateway: app.get(RealtimeGateway),
    url: `http://127.0.0.1:${address.port}`,
    close: () => app.close(),
  };
}

type Received = { event: string; args: unknown[] };

/** A Socket.IO client that remembers everything it received, so a test can look back at it. */
export class TestSocket {
  readonly received: Received[] = [];
  disconnectReason: string | undefined;

  constructor(readonly socket: Socket) {
    socket.onAny((event: string, ...args: unknown[]) => {
      this.received.push({ event, args });
    });
    socket.on('disconnect', (reason: string) => {
      this.disconnectReason = reason;
    });
  }

  get connected(): boolean {
    return this.socket.connected;
  }

  emit(event: string, ...args: unknown[]): void {
    this.socket.emit(event, ...args);
  }

  /** Events of this name received so far (and from now on). */
  eventsNamed(event: string): unknown[][] {
    return this.received.filter((entry) => entry.event === event).map((entry) => entry.args);
  }

  /** Resolves with the arguments of the first matching event, including ones that already arrived. */
  async waitForEvent(
    event: string,
    predicate: (args: unknown[]) => boolean = () => true,
    timeoutMs = 5_000,
  ): Promise<unknown[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const match = this.eventsNamed(event).find(predicate);
      if (match !== undefined) return match;
      if (Date.now() > deadline) throw new Error(`timed out waiting for "${event}"`);
      await delay(25);
    }
  }

  /** Resolves with the disconnect reason once the socket is closed. */
  async waitForDisconnect(timeoutMs = 5_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (this.disconnectReason === undefined) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the socket to close');
      await delay(25);
    }
    return this.disconnectReason;
  }

  /** True if no event of this name arrives within `forMs`. */
  async neverReceives(event: string, forMs = 400): Promise<boolean> {
    const before = this.eventsNamed(event).length;
    await delay(forMs);
    return this.eventsNamed(event).length === before;
  }

  close(): void {
    this.socket.close();
  }
}

export type ConnectOptions = {
  /** Extra query-string parameters (used to prove that credentials in the URL are refused). */
  query?: Record<string, string>;
  transports?: ('websocket' | 'polling')[];
};

/**
 * Opens a socket the way the app does: websocket only, the ticket in the handshake `auth`, no
 * automatic reconnection. Resolves once connected; rejects with the server's `connect_error`
 * message (`unauthorized`, `unavailable`) or with the transport's own error.
 */
export function connectSocket(
  url: string,
  auth: Record<string, unknown> | undefined,
  options: ConnectOptions = {},
): Promise<TestSocket> {
  return new Promise((resolve, reject) => {
    const socket = io(url, {
      transports: options.transports ?? ['websocket'],
      ...(auth === undefined ? {} : { auth }),
      ...(options.query === undefined ? {} : { query: options.query }),
      forceNew: true,
      reconnection: false,
      timeout: 5_000,
    });
    const client = new TestSocket(socket);
    socket.once('connect', () => resolve(client));
    socket.once('connect_error', (error: Error) => {
      socket.close();
      reject(new Error(error.message));
    });
  });
}

/** A ticket for the device the access token is bound to. Fails the test if the API says no. */
export async function fetchTicket(stack: Stack, accessToken: string): Promise<string> {
  const response = await stack.client.post('/api/realtime/ticket', undefined, {
    token: accessToken,
  });
  if (response.status !== 200) {
    throw new Error(`ticket request failed with ${response.status}: ${response.text}`);
  }
  return response.json<{ ticket: string }>().ticket;
}

/** A ticket, then a connection with it. */
export async function connectDevice(
  stack: Stack,
  node: RealtimeNode,
  accessToken: string,
): Promise<TestSocket> {
  return connectSocket(node.url, { ticket: await fetchTicket(stack, accessToken) });
}
