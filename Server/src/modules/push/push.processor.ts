import { Inject, Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { z } from 'zod';
import { PrismaService } from '../../common/database/prisma.service.js';
import { LOGGER } from '../../common/logger.module.js';
import { PUSH_CLIENT, type PushClient } from './push-client.js';
import { pushPayloadSchema, toFcmData } from './push.payload.js';

const jobSchema = z.strictObject({ deviceId: z.uuid(), payload: pushPayloadSchema });

/** A delivery that did not work but may next time. Carries the FCM error code and nothing else. */
export class PushDeliveryError extends Error {
  constructor(readonly code: string) {
    super(`push delivery failed: ${code}`);
    this.name = 'PushDeliveryError';
  }
}

/**
 * What one `push` job does. It is the whole logic of sending, with no BullMQ in it, so it can be
 * tested without Redis and run twice without harm (a duplicate push costs nothing: the app
 * deduplicates push against socket delivery).
 *
 * The FCM token is read from the database NOW, not carried in the job: a token that was replaced,
 * cleared or removed with its device while the job waited is never used.
 */
@Injectable()
export class PushProcessor {
  private loggedDisabled = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(PUSH_CLIENT) private readonly client: PushClient,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /** Resolves when there is nothing more to do; throws only when a retry could help. */
  async handle(rawJob: unknown): Promise<void> {
    const parsed = jobSchema.safeParse(rawJob);
    if (!parsed.success) {
      // A job we cannot read will not become readable on retry.
      throw new UnrecoverableError('invalid push job');
    }
    const { deviceId, payload } = parsed.data;

    if (!this.client.enabled) {
      if (!this.loggedDisabled) {
        this.loggedDisabled = true;
        this.logger.warn('push is disabled (FCM_SERVICE_ACCOUNT_JSON is not set): skipping jobs');
      }
      return;
    }

    const device = await this.prisma.device.findUnique({
      where: { id: deviceId },
      select: { fcmToken: true, revokedAt: true },
    });
    if (device === null || device.revokedAt !== null || device.fcmToken === null) {
      this.logger.debug({ deviceId }, 'push skipped: the device has no usable push token');
      return;
    }

    const result = await this.client.send(device.fcmToken, toFcmData(payload));
    if (result.ok) {
      this.logger.debug({ deviceId, type: payload.type }, 'push sent');
      return;
    }

    if (result.reason === 'invalid_token') {
      // Compare-and-clear: only if the device still holds THIS token, so a token the app has just
      // registered is not wiped by a failure about the old one.
      await this.prisma.device.updateMany({
        where: { id: deviceId, fcmToken: device.fcmToken },
        data: { fcmToken: null },
      });
      this.logger.info({ deviceId, code: result.code }, 'push token rejected by FCM, cleared');
      return;
    }

    throw new PushDeliveryError(result.code);
  }
}
