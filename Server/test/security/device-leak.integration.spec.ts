import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigService, getRuntimeConfig } from '../../src/common/config/config.service.js';
import type { PushClient, PushSendResult } from '../../src/modules/push/push-client.js';
import { PushProcessor } from '../../src/modules/push/push.processor.js';
import { PushService } from '../../src/modules/push/push.service.js';
import { PushWorker } from '../../src/modules/push/push.worker.js';
import {
  freshIp,
  type ApiResponse,
  type RegisteredDevice,
  type RequestOptions,
} from '../integration/helpers/client.js';
import {
  connectSocket,
  startRealtimeNode,
  type RealtimeNode,
} from '../integration/helpers/realtime.js';
import {
  POSTGRES_PASSWORD,
  REDIS_PASSWORD,
  startStack,
  stopStack,
  type Stack,
} from '../integration/helpers/stack.js';
import { fcmEnv } from '../helpers/test-config.js';

// Needs Docker. Rule 8 for Phase 3: never log tickets, FCM tokens, the Firebase key, or a
// credential that arrived in a URL. The whole device and realtime lifecycle runs at TRACE level
// (API, a realtime instance and the push worker share one capturing logger), then every secret it
// used is looked for in the logs, in responses, in Postgres and in every kind of Redis value.

const INTEGRITY_TOKEN = 'DEVICE_INTEGRITY_SENTINEL_5d1e90c2f8';
const URL_TOKEN = 'URL_TOKEN_SENTINEL_a81b3c47d2';
const URL_ACCESS_TOKEN = 'URL_ACCESS_TOKEN_SENTINEL_f02e6b19c3';
const fcm = (label: string): string =>
  `${label}_FCM_SENTINEL_${randomBytes(8).toString('hex')}:APA91bX`;

class RecordingClient implements PushClient {
  readonly enabled = true;
  script: PushSendResult[] = [];
  sent = 0;
  send(): Promise<PushSendResult> {
    this.sent += 1;
    return Promise.resolve(this.script.shift() ?? { ok: true });
  }
}

type Transcript = { label: string; response: ApiResponse };

describe('Phase 3 secrets never leak', () => {
  let stack: Stack;
  let node: RealtimeNode;
  let worker: PushWorker;
  let client: RecordingClient;
  const transcript: Transcript[] = [];
  const secrets = new Map<string, string>();
  /** Secrets that are legitimately stored in Postgres (a push token is needed to send a push). */
  const storedInPostgres = new Set<string>();
  const issuedBy = new Map<string, string>();
  const firebaseEnv = fcmEnv();

  beforeAll(async () => {
    stack = await startStack({ captureLogs: true, env: firebaseEnv });
    node = await startRealtimeNode(stack);
    client = new RecordingClient();
    worker = new PushWorker(
      new ConfigService(getRuntimeConfig()),
      new PushProcessor(stack.prisma, client, stack.logger),
      stack.logger,
    );
    worker.onModuleInit();
  });
  afterAll(async () => {
    await node?.close();
    await worker?.onModuleDestroy();
    await stopStack(stack);
  });

  async function call(
    label: string,
    method: string,
    url: string,
    options: RequestOptions = {},
  ): Promise<ApiResponse> {
    const response = await stack.client.request(method, url, options);
    transcript.push({ label, response });
    return response;
  }

  it('runs the whole device and realtime lifecycle', async () => {
    const pushA = fcm('first');
    const pushB = fcm('second');
    for (const [value, what] of [
      [pushA, 'first push token'],
      [pushB, 'second push token'],
      [INTEGRITY_TOKEN, 'device integrity token'],
      [URL_TOKEN, 'token in the URL'],
      [URL_ACCESS_TOKEN, 'access_token in the URL'],
      [REDIS_PASSWORD, 'redis password'],
      [POSTGRES_PASSWORD, 'postgres password'],
    ] as const) {
      secrets.set(value, what);
    }
    storedInPostgres.add(pushA).add(pushB);
    const firebaseKey = (
      JSON.parse(firebaseEnv['FCM_SERVICE_ACCOUNT_JSON'] ?? '{}') as {
        private_key: string;
      }
    ).private_key;
    secrets.set(firebaseKey.split('\n')[1] ?? 'x', 'Firebase private key');
    secrets.set(stack.jwtKeys.privatePem.split('\n')[1] ?? 'y', 'JWT private key');

    const user = await stack.client.signUp();
    const nonce = await stack.client.nonce(freshIp());
    const registered = await call('register device', 'POST', '/api/devices/register', {
      token: user.accessToken,
      ip: freshIp(),
      body: {
        name: 'Leak Phone',
        model: 'Pixel 9',
        integrityToken: INTEGRITY_TOKEN,
        integrityNonce: nonce,
        fcmToken: pushA,
      },
    });
    expect(registered.status).toBe(201);
    const device = registered.json<RegisteredDevice>();
    for (const [value, what] of [
      [device.accessToken, 'device access token'],
      [device.refreshToken, 'device refresh token'],
    ] as const) {
      secrets.set(value, what);
      issuedBy.set(value, 'register device');
    }

    await call('list', 'GET', '/api/devices', { token: device.accessToken });
    await call('rename', 'PATCH', `/api/devices/${device.device.id}`, {
      token: device.accessToken,
      body: { name: 'Leak Phone 2' },
    });
    await call('push token', 'PUT', `/api/devices/${device.device.id}/push-token`, {
      token: device.accessToken,
      body: { fcmToken: pushB },
    });
    // A rejected push-token update, with a token in the body.
    await call('push token (rejected)', 'PUT', `/api/devices/${device.device.id}/push-token`, {
      token: device.accessToken,
      body: { fcmToken: fcm('bad'), extra: fcm('extra') },
    });

    // Tickets: one used, one replayed, one smuggled into the URL, junk.
    const issue = async (label: string): Promise<string> => {
      const response = await call(label, 'POST', '/api/realtime/ticket', {
        token: device.accessToken,
      });
      const { ticket } = response.json<{ ticket: string }>();
      secrets.set(ticket, `ticket (${label})`);
      issuedBy.set(ticket, label);
      return ticket;
    };
    const used = await issue('ticket 1');
    const socket = await connectSocket(node.url, { ticket: used });
    await new Promise<void>((resolve) => socket.socket.emit('ping', () => resolve()));
    socket.emit('not-an-event', { ticket: used, pushToken: pushA });
    await expect(connectSocket(node.url, { ticket: used })).rejects.toThrow('unauthorized');
    const inUrl = await issue('ticket 2');
    await expect(
      connectSocket(
        node.url,
        { ticket: inUrl },
        { query: { token: URL_TOKEN, access_token: URL_ACCESS_TOKEN, ticket: inUrl } },
      ),
    ).rejects.toThrow();
    await expect(connectSocket(node.url, { ticket: 'Z'.repeat(43) })).rejects.toThrow();
    socket.close();

    // Pushes: a good one, one FCM rejects (the token is cleared), a transient failure.
    client.script = [
      { ok: true },
      { ok: false, reason: 'transient', code: 'messaging/internal-error' },
    ];
    await call('push test', 'POST', '/api/dev/push-test', { token: device.accessToken });
    const push = stack.app.get(PushService, { strict: false });
    await push.sendDataMessage(device.device.id, {
      type: 'session_request',
      sessionId: randomUUID(),
    });
    await delay(2_500);

    await call('remove device', 'DELETE', `/api/devices/${device.device.id}`, {
      token: device.accessToken,
    });
    await call('me (removed device)', 'GET', '/api/me', { token: device.accessToken });
    await call('refresh (removed device)', 'POST', '/api/auth/refresh', {
      body: { refreshToken: device.refreshToken },
    });

    expect(secrets.size).toBeGreaterThan(12);
    expect(transcript.length).toBeGreaterThan(10);
  });

  it('no log line contains a ticket, push token, URL credential, device token or key', () => {
    const logs = stack.logText();
    expect(logs.length).toBeGreaterThan(1_000); // the capture really captured (trace level)
    expect(logs).toContain('"audit":true');
    expect(logs).toContain('device_registered');
    const leaked = [...secrets].filter(([value]) => logs.includes(value)).map(([, what]) => what);
    expect(leaked).toEqual([]);
  });

  it('the log does not contain the query string of a refused handshake', () => {
    const logs = stack.logText();
    expect(logs).not.toContain('access_token=');
    expect(logs).not.toContain('token=');
  });

  it('a ticket appears in the response that issued it and in no other response', () => {
    const offenders: string[] = [];
    for (const [value, issuer] of issuedBy) {
      for (const { label, response } of transcript) {
        if (label !== issuer && response.text.includes(value)) {
          offenders.push(`${issuer} secret found in the response of "${label}"`);
        }
      }
    }
    expect(issuedBy.size).toBeGreaterThanOrEqual(4);
    expect(offenders).toEqual([]);
  });

  it('no response ever echoes a push token, the integrity token or a URL credential', () => {
    const echoed = transcript.flatMap(({ label, response }) =>
      [...secrets]
        .filter(([, what]) => /push token|integrity token|URL|in the URL|Firebase/.test(what))
        .filter(([value]) => response.text.includes(value))
        .map(([, what]) => `${label} echoed the ${what}`),
    );
    expect(echoed).toEqual([]);
  });

  it('Postgres holds no raw ticket, token or password (a push token is stored: it is needed to send)', async () => {
    const rows = JSON.stringify([
      await stack.prisma.$queryRaw`SELECT * FROM refresh_tokens`,
      await stack.prisma.$queryRaw`SELECT * FROM users`,
      await stack.prisma
        .$queryRaw`SELECT id, public_id, user_id, name, model, platform, last_seen_at, revoked_at FROM devices`,
    ]);
    const leaked = [...secrets]
      .filter(([value]) => !storedInPostgres.has(value) && rows.includes(value))
      .map(([, what]) => what);
    expect(leaked).toEqual([]);
  });

  it('a removed device keeps no push token in Postgres', async () => {
    const stored = await stack.prisma.device.findMany({ where: { revokedAt: { not: null } } });
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((device) => device.fcmToken === null)).toBe(true);
  });

  it('Redis holds no raw ticket, push token or credential, in any key or any kind of value', async () => {
    const keys = await stack.redisClient.keys('*');
    const entries: string[] = [...keys];
    for (const key of keys) {
      switch (await stack.redisClient.type(key)) {
        case 'string':
          entries.push((await stack.redisClient.get(key)) ?? '');
          break;
        case 'hash':
          entries.push(JSON.stringify(await stack.redisClient.hgetall(key)));
          break;
        case 'zset':
          entries.push(...(await stack.redisClient.zrange(key, 0, -1)));
          break;
        case 'list':
          entries.push(...(await stack.redisClient.lrange(key, 0, -1)));
          break;
        case 'set':
          entries.push(...(await stack.redisClient.smembers(key)));
          break;
        default:
          break;
      }
    }
    const dump = entries.join('\n');
    expect(keys.some((key) => key.startsWith('bull:push:'))).toBe(true); // the queue was inspected too
    const leaked = [...secrets]
      .filter(([, what]) => what !== 'redis password')
      .filter(([value]) => dump.includes(value))
      .map(([, what]) => what);
    expect(leaked).toEqual([]);
  });
});
