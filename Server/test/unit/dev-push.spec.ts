import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '../../src/common/config/config.service.js';
import type { PrismaService } from '../../src/common/database/prisma.service.js';
import { AppException } from '../../src/common/errors/app.exception.js';
import type { RateLimitService } from '../../src/common/rate-limit/rate-limit.service.js';
import { DevPushService } from '../../src/modules/dev/dev-push.service.js';
import type { PushService } from '../../src/modules/push/push.service.js';

const DEVICE = randomUUID();
const USER = randomUUID();
const actor = { userId: USER, deviceId: DEVICE, familyId: randomUUID() };

function setup(options: { nodeEnv?: string; configured?: boolean; token?: string | null } = {}) {
  const config = {
    get: (key: string) => (key === 'NODE_ENV' ? (options.nodeEnv ?? 'development') : undefined),
  };
  const findFirst = vi
    .fn()
    .mockResolvedValue(
      options.token === undefined ? { fcmToken: 'some-token' } : { fcmToken: options.token },
    );
  const consume = vi.fn().mockResolvedValue(undefined);
  const sendDataMessage = vi.fn().mockResolvedValue(undefined);
  const service = new DevPushService(
    config as unknown as ConfigService,
    { device: { findFirst } } as unknown as PrismaService,
    { isConfigured: () => options.configured ?? true, sendDataMessage } as unknown as PushService,
    { consume } as unknown as RateLimitService,
  );
  return { service, findFirst, consume, sendDataMessage };
}

describe('POST /api/dev/push-test (the service)', () => {
  it("queues a test push for the caller's own device", async () => {
    const { service, sendDataMessage } = setup();
    await service.sendTestPush(actor);
    expect(sendDataMessage).toHaveBeenCalledWith(DEVICE, { type: 'test' });
  });

  it('is a plain 404 in production, before anything else happens', async () => {
    const { service, findFirst, consume, sendDataMessage } = setup({ nodeEnv: 'production' });
    const error = await service.sendTestPush(actor).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AppException);
    expect(error).toMatchObject({ code: 'not_found', status: 404 });
    expect(consume).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(sendDataMessage).not.toHaveBeenCalled();
  });

  it('needs a token bound to a device: 403 device_not_registered', async () => {
    const { service, sendDataMessage } = setup();
    await expect(service.sendTestPush({ ...actor, deviceId: null })).rejects.toMatchObject({
      code: 'device_not_registered',
      status: 403,
    });
    expect(sendDataMessage).not.toHaveBeenCalled();
  });

  it('answers 503 when push is not configured on the server', async () => {
    const { service, sendDataMessage } = setup({ configured: false });
    await expect(service.sendTestPush(actor)).rejects.toMatchObject({
      code: 'service_unavailable',
      status: 503,
    });
    expect(sendDataMessage).not.toHaveBeenCalled();
  });

  it('answers 409 when the device has no push token yet', async () => {
    const { service, sendDataMessage } = setup({ token: null });
    await expect(service.sendTestPush(actor)).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
    expect(sendDataMessage).not.toHaveBeenCalled();
  });

  it('is limited to 10 per minute per device', async () => {
    const { service, consume } = setup();
    await service.sendTestPush(actor);
    expect(consume).toHaveBeenCalledWith('push-test:device', DEVICE, 10, 60);
  });
});

describe('the dev module is not part of the API in production', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function appImports(nodeEnv: string) {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.resetModules();
    const { AppModule } = await import('../../src/app.module.js');
    const { DevModule } = await import('../../src/modules/dev/dev.module.js');
    return {
      imports: Reflect.getMetadata('imports', AppModule) as unknown[],
      DevModule,
    };
  }

  it.each(['development', 'test'])('NODE_ENV=%s imports it', async (nodeEnv) => {
    const { imports, DevModule } = await appImports(nodeEnv);
    expect(imports).toContain(DevModule);
  });

  it('NODE_ENV=production does not import it, so the route does not exist', async () => {
    const { imports, DevModule } = await appImports('production');
    expect(imports).not.toContain(DevModule);
  });
});
