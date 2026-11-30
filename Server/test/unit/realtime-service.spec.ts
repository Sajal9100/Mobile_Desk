import { describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';
import type { RedisService } from '../../src/common/redis/redis.service.js';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.js';

// The API's handle on the realtime process. What matters most: it NEVER throws and never leaves an
// unhandled rejection, because it runs after a database change that has already been committed
// (vitest fails a test on an unhandled rejection, which is the check for the second part).

const DEVICE = '3f2c9d1e-0000-4000-8000-000000000001';
const USER = '3f2c9d1e-0000-4000-8000-000000000002';

function makeService(
  publish: (channel: string | Buffer, message: string | Buffer) => Promise<number>,
) {
  const calls: { channel: string; message: Buffer }[] = [];
  const redis = {
    client: {
      publish: vi.fn((channel: string | Buffer, message: string | Buffer) => {
        calls.push({ channel: String(channel), message: Buffer.from(message) });
        return publish(channel, message);
      }),
    },
  } as unknown as RedisService;
  const warn = vi.fn();
  const logger = { warn } as unknown as Logger;
  return { service: new RealtimeService(redis, logger), calls, warn };
}

describe('RealtimeService', () => {
  it('asks every realtime instance to close the sockets of a device, through the request channel', async () => {
    const { service, calls } = makeService(() => Promise.resolve(1));
    await service.disconnectDevice(DEVICE);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.channel).toBe('socket.io-request#/#');
    // The room is derived from the id the caller passed; MessagePack keeps strings as UTF-8.
    expect(calls[0]?.message.toString('utf8')).toContain(`device:${DEVICE}`);
  });

  it('asks every realtime instance to close the sockets of a user', async () => {
    const { service, calls } = makeService(() => Promise.resolve(1));
    await service.disconnectUser(USER);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.message.toString('utf8')).toContain(`user:${USER}`);
  });

  it('does not throw when Redis cannot publish, and logs the error code only', async () => {
    const { service, warn } = makeService(() =>
      Promise.reject(
        Object.assign(new Error('connection is closed redis://:secret@host'), {
          code: 'ECONNRESET',
        }),
      ),
    );

    await expect(service.disconnectDevice(DEVICE)).resolves.toBeUndefined();
    await expect(service.disconnectUser(USER)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('ECONNRESET');
    expect(logged).not.toContain('secret');
    expect(logged).not.toContain(DEVICE);
  });

  it('concurrent calls do not mix up their publishes', async () => {
    const { service, calls } = makeService(() => Promise.resolve(1));
    await Promise.all([service.disconnectDevice(DEVICE), service.disconnectUser(USER)]);
    expect(calls).toHaveLength(2);
    const text = calls.map((call) => call.message.toString('utf8'));
    expect(text.filter((value) => value.includes(`device:${DEVICE}`))).toHaveLength(1);
    expect(text.filter((value) => value.includes(`user:${USER}`))).toHaveLength(1);
  });
});
