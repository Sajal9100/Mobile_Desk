import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import type { PrismaService } from '../../src/common/database/prisma.service.js';
import type { PushClient, PushSendResult } from '../../src/modules/push/push-client.js';
import { PushDeliveryError, PushProcessor } from '../../src/modules/push/push.processor.js';

const DEVICE = randomUUID();
const TOKEN = 'SENTINEL_PROCESSOR_TOKEN_77:APA91bExample';

type Row = { fcmToken: string | null; revokedAt: Date | null } | null;

function setup(options: { row?: Row; result?: PushSendResult; enabled?: boolean } = {}) {
  const row: Row = options.row === undefined ? { fcmToken: TOKEN, revokedAt: null } : options.row;
  const findUnique = vi.fn().mockResolvedValue(row);
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const prisma = { device: { findUnique, updateMany } } as unknown as PrismaService;
  const send = vi.fn().mockResolvedValue(options.result ?? { ok: true });
  const client: PushClient = { enabled: options.enabled ?? true, send };
  const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const processor = new PushProcessor(prisma, client, log as unknown as Logger);
  return { processor, findUnique, updateMany, send, log };
}

const TEST_JOB = { deviceId: DEVICE, payload: { type: 'test' } };

describe('PushProcessor', () => {
  it('sends the data to the token the device has NOW', async () => {
    const { processor, send, findUnique } = setup();
    await processor.handle(TEST_JOB);
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: DEVICE },
      select: { fcmToken: true, revokedAt: true },
    });
    expect(send).toHaveBeenCalledWith(TOKEN, { type: 'test' });
  });

  it('a session request carries the type and the session id, nothing else', async () => {
    const sessionId = randomUUID();
    const { processor, send } = setup();
    await processor.handle({ deviceId: DEVICE, payload: { type: 'session_request', sessionId } });
    expect(send).toHaveBeenCalledWith(TOKEN, { type: 'session_request', sessionId });
  });

  it.each([
    ['a payload with an extra key', { deviceId: DEVICE, payload: { type: 'test', name: 'Alice' } }],
    ['an unknown type', { deviceId: DEVICE, payload: { type: 'chat' } }],
    ['a device id that is not a UUID', { deviceId: 'x', payload: { type: 'test' } }],
    ['an extra field on the job', { deviceId: DEVICE, payload: { type: 'test' }, fcmToken: TOKEN }],
    ['nothing', undefined],
  ])('refuses %s as unrecoverable: a retry cannot fix it', async (_label, job) => {
    const { processor, send } = setup();
    await expect(processor.handle(job)).rejects.toMatchObject({ name: 'UnrecoverableError' });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['the device is gone', null],
    ['the device was removed', { fcmToken: TOKEN, revokedAt: new Date() }],
    ['the device has no push token any more', { fcmToken: null, revokedAt: null }],
  ])('sends nothing when %s, and that is not an error', async (_label, row) => {
    const { processor, send } = setup({ row });
    await expect(processor.handle(TEST_JOB)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('clears a token that FCM says is dead, only if the device still holds that token, and does not retry', async () => {
    const { processor, updateMany } = setup({
      result: {
        ok: false,
        reason: 'invalid_token',
        code: 'messaging/registration-token-not-registered',
      },
    });
    await expect(processor.handle(TEST_JOB)).resolves.toBeUndefined();
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: DEVICE, fcmToken: TOKEN },
      data: { fcmToken: null },
    });
  });

  it('a transient failure throws, so the queue retries with backoff, and the token stays', async () => {
    const { processor, updateMany } = setup({
      result: { ok: false, reason: 'transient', code: 'messaging/server-unavailable' },
    });
    const error = await processor.handle(TEST_JOB).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(PushDeliveryError);
    expect((error as PushDeliveryError).code).toBe('messaging/server-unavailable');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('with push disabled it skips the job without touching the database, and says so once', async () => {
    const { processor, findUnique, send, log } = setup({ enabled: false });
    await processor.handle(TEST_JOB);
    await processor.handle(TEST_JOB);
    expect(findUnique).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('never logs or throws the token', async () => {
    const cases: PushSendResult[] = [
      { ok: true },
      { ok: false, reason: 'invalid_token', code: 'messaging/invalid-registration-token' },
      { ok: false, reason: 'transient', code: 'messaging/internal-error' },
    ];
    for (const result of cases) {
      const { processor, log } = setup({ result });
      const outcome = await processor.handle(TEST_JOB).then(
        () => 'resolved',
        (error: Error) => error.message,
      );
      expect(
        JSON.stringify([log.warn.mock.calls, log.info.mock.calls, log.debug.mock.calls, outcome]),
      ).not.toContain(TOKEN);
    }
  });
});
