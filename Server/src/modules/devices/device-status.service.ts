import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { PrismaService } from '../../common/database/prisma.service.js';
import { AppException } from '../../common/errors/app.exception.js';
import { LOGGER } from '../../common/logger.module.js';
import { RedisService } from '../../common/redis/redis.service.js';

/**
 * How long a "this device is still allowed" answer is cached. Removal clears the entry, so this is
 * only the worst case if that clearing fails.
 */
export const DEVICE_STATUS_TTL_SECONDS = 60;

const keyFor = (deviceId: string): string => `device-status:${deviceId}`;

type CachedStatus = 'active' | 'revoked';

/**
 * Whether a device may still act: it exists and has not been removed. The AuthGuard asks for every
 * request that carries a device-bound token, and the realtime gateway asks at connect and on
 * heartbeat, so the answer is cached in Redis for 60 s. Removing a device clears the entry.
 */
@Injectable()
export class DeviceStatusService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async isActive(deviceId: string): Promise<boolean> {
    const cached = await this.readCache(deviceId);
    if (cached !== undefined) return cached === 'active';

    // The cache is an optimisation only: when it cannot answer we still decide, from the database.
    // If the database cannot answer either, deny with a retryable 503 (fail closed).
    let device: { revokedAt: Date | null } | null;
    try {
      device = await this.prisma.device.findUnique({
        where: { id: deviceId },
        select: { revokedAt: true },
      });
    } catch (error) {
      this.logger.warn({ name: (error as Error).name }, 'device status lookup failed, denying');
      throw AppException.serviceUnavailable();
    }

    const status: CachedStatus =
      device !== null && device.revokedAt === null ? 'active' : 'revoked';
    await this.writeCache(deviceId, status);
    return status === 'active';
  }

  /** Forget the cached answer (after a removal) so the change applies at once. Best effort. */
  async invalidate(deviceId: string): Promise<void> {
    try {
      await this.redis.client.del(keyFor(deviceId));
    } catch {
      // The entry expires within DEVICE_STATUS_TTL_SECONDS anyway.
      this.logger.warn({ deviceId }, 'could not clear the device status cache');
    }
  }

  private async readCache(deviceId: string): Promise<CachedStatus | undefined> {
    try {
      const value = await this.redis.client.get(keyFor(deviceId));
      return value === 'active' || value === 'revoked' ? value : undefined;
    } catch {
      return undefined;
    }
  }

  private async writeCache(deviceId: string, status: CachedStatus): Promise<void> {
    try {
      await this.redis.client.set(keyFor(deviceId), status, 'EX', DEVICE_STATUS_TTL_SECONDS);
    } catch {
      // Not fatal: the next request asks the database again.
    }
  }
}
