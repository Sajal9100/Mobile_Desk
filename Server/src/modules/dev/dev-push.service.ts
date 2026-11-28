import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '../../common/config/config.service.js';
import { PrismaService } from '../../common/database/prisma.service.js';
import { AppException } from '../../common/errors/app.exception.js';
import { requireDeviceId, type Actor } from '../../common/guards/actor.js';
import { RateLimitService } from '../../common/rate-limit/rate-limit.service.js';
import { PushService } from '../push/push.service.js';

/** Development helpers. They do not exist in production. */
@Injectable()
export class DevPushService {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PushService) private readonly push: PushService,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
  ) {}

  /**
   * Sends `{ type: "test" }` to the caller's own device, for the app team's M4 gate (a
   * backgrounded phone receives it).
   *
   * The module is only imported when NODE_ENV is not `production`; this check is the second lock,
   * on the validated configuration, so a mistake in the first still ends in a plain 404.
   */
  async sendTestPush(actor: Actor): Promise<void> {
    if (this.config.get('NODE_ENV') === 'production') throw AppException.notFound();

    const deviceId = requireDeviceId(actor);
    await this.rateLimit.consume('push-test:device', deviceId, 10, 60);
    if (!this.push.isConfigured()) {
      throw AppException.serviceUnavailable('Push notifications are not configured on this server');
    }

    const device = await this.prisma.device.findFirst({
      where: { id: deviceId, userId: actor.userId, revokedAt: null },
      select: { fcmToken: true },
    });
    if (device === null) throw AppException.notFound();
    if (device.fcmToken === null) {
      throw AppException.conflict(
        'This device has no push token yet; send one with PUT /api/devices/{id}/push-token',
      );
    }
    await this.push.sendDataMessage(deviceId, { type: 'test' });
  }
}
