import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConfigService, getRuntimeConfig } from '../../src/common/config/config.service.js';
import type { PushClient, PushSendResult } from '../../src/modules/push/push-client.js';
import { PUSH_QUEUE } from '../../src/modules/push/push.constants.js';
import { PushProcessor } from '../../src/modules/push/push.processor.js';
import { PushService } from '../../src/modules/push/push.service.js';
import { PushWorker } from '../../src/modules/push/push.worker.js';
import { fcmEnv } from '../helpers/test-config.js';
import type { ErrorPayload } from './helpers/client.js';
import { startStack, stopStack, waitFor, type Stack } from './helpers/stack.js';

// Needs Docker. Push through the real BullMQ queue and the real worker class, with the Firebase
// client replaced by a fake that records what it was asked to send.

type Sent = { token: string; data: Record<string, string> };

class FakePushClient implements PushClient {
  readonly enabled = true;
  readonly sent: Sent[] = [];
  /** Results to hand out, in order; once empty every send succeeds. */
  script: (PushSendResult | ((token: string) => Promise<PushSendResult>))[] = [];

  async send(token: string, data: Record<string, string>): Promise<PushSendResult> {
    this.sent.push({ token, data });
    const next = this.script.shift();
    if (next === undefined) return { ok: true };
    return typeof next === 'function' ? next(token) : next;
  }

  reset(): void {
    this.sent.length = 0;
    this.script = [];
  }
}

const INVALID: PushSendResult = {
  ok: false,
  reason: 'invalid_token',
  code: 'messaging/registration-token-not-registered',
};
const TRANSIENT: PushSendResult = {
  ok: false,
  reason: 'transient',
  code: 'messaging/server-unavailable',
};

const fcmToken = (): string =>
  `${randomUUID().replaceAll('-', '')}:APA91b${randomBytes(40).toString('base64url')}`;
const codeOf = (response: { json: <T>() => T }) => response.json<ErrorPayload>().error.code;

describe('push', () => {
  let stack: Stack;
  let fake: FakePushClient;
  let worker: PushWorker;
  let push: PushService;
  let inspector: Queue;
  let inspectorConnection: Redis;

  beforeAll(async () => {
    stack = await startStack({ captureLogs: true, env: fcmEnv() });
    fake = new FakePushClient();
    worker = new PushWorker(
      new ConfigService(getRuntimeConfig()),
      new PushProcessor(stack.prisma, fake, stack.logger),
      stack.logger,
    );
    worker.onModuleInit();
    push = stack.app.get(PushService, { strict: false });
    inspectorConnection = new Redis(stack.redis.getConnectionUrl(), { maxRetriesPerRequest: null });
    inspector = new Queue(PUSH_QUEUE, { connection: inspectorConnection });
  });
  afterAll(async () => {
    await inspector?.close();
    inspectorConnection?.disconnect();
    await worker?.onModuleDestroy();
    await stopStack(stack);
  });
  beforeEach(() => {
    fake.reset();
  });

  /** A signed-in device with a push token. */
  async function deviceWithToken() {
    const token = fcmToken();
    const user = await stack.client.signUpWithDevice({}, { fcmToken: token });
    return { ...user, token };
  }
  const waitForSends = (count: number, timeoutMs = 8_000) =>
    waitFor(
      () => Promise.resolve(fake.sent.length),
      (length) => length >= count,
      timeoutMs,
    );

  describe('POST /api/dev/push-test', () => {
    it('sends a data-only { type: "test" } to the caller\'s own device, through the queue', async () => {
      const user = await deviceWithToken();
      const response = await stack.client.post('/api/dev/push-test', undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(204);

      await waitForSends(1);
      expect(fake.sent).toEqual([{ token: user.token, data: { type: 'test' } }]);
    });

    it('needs a device-bound token, an access token, and a push token on the device', async () => {
      const unbound = await stack.client.signUp();
      const none = await stack.client.post('/api/dev/push-test', undefined);
      expect(none.status).toBe(401);

      const notRegistered = await stack.client.post('/api/dev/push-test', undefined, {
        token: unbound.accessToken,
      });
      expect(notRegistered.status).toBe(403);
      expect(codeOf(notRegistered)).toBe('device_not_registered');

      const withoutToken = await stack.client.signUpWithDevice();
      const noPushToken = await stack.client.post('/api/dev/push-test', undefined, {
        token: withoutToken.accessToken,
      });
      expect(noPushToken.status).toBe(409);
      expect(codeOf(noPushToken)).toBe('conflict');

      await delay(300);
      expect(fake.sent).toHaveLength(0);
    });

    it('is limited to 10 per minute per device', async () => {
      const user = await deviceWithToken();
      for (let i = 0; i < 10; i++) {
        expect(
          (await stack.client.post('/api/dev/push-test', undefined, { token: user.accessToken }))
            .status,
        ).toBe(204);
      }
      const limited = await stack.client.post('/api/dev/push-test', undefined, {
        token: user.accessToken,
      });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      await waitForSends(10);
    });

    it('the token of a removed device sends nothing', async () => {
      const user = await deviceWithToken();
      await stack.client.delete(`/api/devices/${user.device.id}`, undefined, {
        token: user.accessToken,
      });
      const response = await stack.client.post('/api/dev/push-test', undefined, {
        token: user.accessToken,
      });
      expect(response.status).toBe(401);
      await delay(300);
      expect(fake.sent).toHaveLength(0);
    });
  });

  describe('what is sent', () => {
    it('a session request carries the type and the session id only (no PII reaches FCM)', async () => {
      const user = await deviceWithToken();
      const sessionId = randomUUID();
      await push.sendDataMessage(user.device.id, { type: 'session_request', sessionId });

      await waitForSends(1);
      const [sent] = fake.sent;
      expect(sent?.token).toBe(user.token);
      expect(Object.keys(sent?.data ?? {}).sort()).toEqual(['sessionId', 'type']);
      expect(sent?.data).toEqual({ type: 'session_request', sessionId });
      // Nothing about the account or the phone is in what Google sees.
      const wire = JSON.stringify(sent?.data);
      expect(wire).not.toContain(user.user.email);
      expect(wire).not.toContain(user.user.displayName);
      expect(wire).not.toContain(user.device.name);
      expect(wire).not.toContain(user.device.publicId);
    });

    it('refuses a payload that is not on the allow-list before it is queued', async () => {
      const user = await deviceWithToken();
      const before = await inspector.getJobCounts();
      await expect(
        push.sendDataMessage(user.device.id, {
          type: 'test',
          email: user.user.email,
        } as never),
      ).rejects.toThrow();
      expect(await inspector.getJobCounts()).toEqual(before);
    });

    it('the queued job holds ids and the payload, never the push token', async () => {
      const user = await deviceWithToken();
      await push.sendDataMessage(user.device.id, { type: 'test' });
      await waitForSends(1);

      const jobs = await inspector.getJobs(['completed', 'waiting', 'active', 'delayed', 'failed']);
      const mine = jobs.filter(
        (job) => (job.data as { deviceId?: string }).deviceId === user.device.id,
      );
      expect(mine.length).toBeGreaterThan(0);
      for (const job of mine) {
        expect(Object.keys(job.data as object).sort()).toEqual(['deviceId', 'payload']);
        expect(JSON.stringify(job.data)).not.toContain(user.token);
      }
    });
  });

  describe('delivery problems', () => {
    it('a token FCM rejects is cleared, and the push is not retried', async () => {
      const user = await deviceWithToken();
      fake.script = [INVALID];
      await push.sendDataMessage(user.device.id, { type: 'test' });

      await waitFor(
        () => stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } }),
        (row) => row.fcmToken === null,
      );
      await delay(2_500); // longer than the first backoff step: a retry would have shown up
      expect(fake.sent).toHaveLength(1);
      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.fcmToken).toBeNull();
      expect(row.revokedAt).toBeNull();
    });

    it('a token the app replaced meanwhile is NOT cleared by a failure about the old one', async () => {
      const user = await deviceWithToken();
      const fresh = fcmToken();
      fake.script = [
        async () => {
          // While FCM is "answering", the app registers its new token.
          await stack.prisma.device.update({
            where: { id: user.device.id },
            data: { fcmToken: fresh },
          });
          return INVALID;
        },
      ];
      await push.sendDataMessage(user.device.id, { type: 'test' });
      await waitForSends(1);
      await delay(500);

      const row = await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } });
      expect(row.fcmToken).toBe(fresh);
    });

    it('a transient failure is retried with backoff until it works', async () => {
      const user = await deviceWithToken();
      fake.script = [TRANSIENT, TRANSIENT];
      await push.sendDataMessage(user.device.id, { type: 'test' });

      await waitForSends(3, 10_000);
      expect(fake.sent).toHaveLength(3);
      expect(fake.sent.every((sent) => sent.token === user.token)).toBe(true);
      // It worked in the end: the token is untouched.
      expect(
        (await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } })).fcmToken,
      ).toBe(user.token);
    });

    it('gives up after 4 attempts (one try and three retries), and keeps the token', async () => {
      const user = await deviceWithToken();
      fake.script = [TRANSIENT, TRANSIENT, TRANSIENT, TRANSIENT, TRANSIENT, TRANSIENT];
      await push.sendDataMessage(user.device.id, { type: 'test' });

      await waitForSends(4, 15_000);
      await delay(1_500);
      expect(fake.sent).toHaveLength(4);
      expect(
        (await stack.prisma.device.findUniqueOrThrow({ where: { id: user.device.id } })).fcmToken,
      ).toBe(user.token);
    }, 30_000);

    it('a device removed while its push waited in the queue is not pushed', async () => {
      const user = await deviceWithToken();
      await stack.prisma.device.update({
        where: { id: user.device.id },
        data: { revokedAt: new Date(), fcmToken: null },
      });
      await push.sendDataMessage(user.device.id, { type: 'test' });
      await delay(1_000);
      expect(fake.sent).toHaveLength(0);
    });
  });

  it('never logs a push token', async () => {
    const user = await deviceWithToken();
    fake.script = [TRANSIENT, INVALID];
    await push.sendDataMessage(user.device.id, { type: 'test' });
    await waitForSends(2, 10_000);
    await delay(300);

    const logs = stack.logText();
    expect(logs).toContain('push');
    expect(logs).not.toContain(user.token);
    for (const sent of fake.sent) expect(logs).not.toContain(sent.token);
  });
});
