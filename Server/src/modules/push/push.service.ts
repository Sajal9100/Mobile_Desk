import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { ConfigService } from '../../common/config/config.service.js';
import { AppException } from '../../common/errors/app.exception.js';
import { LOGGER } from '../../common/logger.module.js';
import { PUSH_JOB, PUSH_JOB_OPTIONS, PUSH_QUEUE } from './push.constants.js';
import { pushPayloadSchema, type PushPayload } from './push.payload.js';

/** What a queued push holds: ids and the closed payload. Never the FCM token (read at send time). */
export type PushJobData = { deviceId: string; payload: PushPayload };

/**
 * Asks for a push to be sent to a device. It only queues the work: the sending happens in the
 * worker process (BullMQ queue `push`), with retries.
 */
@Injectable()
export class PushService implements OnModuleDestroy {
  private readonly connection: Redis;
  private readonly queue: Queue<PushJobData>;
  private lastErrorLogAt = 0;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {
    // Fail fast (rule 9): with Redis down `add` rejects at once instead of waiting, and the
    // caller gets a retryable 503 rather than a request that hangs.
    this.connection = new Redis(config.get('REDIS_URL'), {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    this.connection.on('error', (error: NodeJS.ErrnoException) => this.logRedisError(error));
    this.queue = new Queue<PushJobData>(PUSH_QUEUE, { connection: this.connection });
    this.queue.on('error', (error) => this.logRedisError(error));
  }

  /** Whether the server has Firebase credentials. Without them the worker skips every job. */
  isConfigured(): boolean {
    return this.config.get('FCM_SERVICE_ACCOUNT_JSON') !== undefined;
  }

  /**
   * Queues a data-only push for the device's current push token. Payload keys come from the closed
   * list in `push.payload.ts` (a type and opaque ids, nothing a person could read).
   *
   * Redis down: `503` (the push is NOT queued; the caller decides what that means).
   */
  async sendDataMessage(deviceId: string, payload: PushPayload): Promise<void> {
    const checked = pushPayloadSchema.parse(payload);
    try {
      await this.queue.add(PUSH_JOB, { deviceId, payload: checked }, PUSH_JOB_OPTIONS);
    } catch (error) {
      this.logger.warn(
        { code: (error as NodeJS.ErrnoException).code ?? (error as Error).name },
        'push queue unavailable',
      );
      throw AppException.serviceUnavailable();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.race([
      this.queue.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    this.connection.disconnect();
  }

  /** At most one line every 10 s while Redis is down; the error code only, never a URL. */
  private logRedisError(error: unknown): void {
    const now = Date.now();
    if (now - this.lastErrorLogAt < 10_000) return;
    this.lastErrorLogAt = now;
    this.logger.warn(
      { code: (error as NodeJS.ErrnoException).code ?? 'unknown' },
      'push queue error',
    );
  }
}
