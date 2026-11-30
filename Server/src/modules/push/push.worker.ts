import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { ConfigService } from '../../common/config/config.service.js';
import { LOGGER } from '../../common/logger.module.js';
import { PUSH_QUEUE } from './push.constants.js';
import { PushDeliveryError, PushProcessor } from './push.processor.js';

/**
 * The consumer of the `push` queue, in the worker process.
 *
 * BullMQ workers need their own Redis connection with `maxRetriesPerRequest: null` (they use
 * blocking commands), which would break the fail-fast client of the request path. Redis being down
 * at start is not fatal: ioredis keeps reconnecting and the worker resumes by itself.
 *
 * Operations note (Phase 6): BullMQ needs the Redis eviction policy `noeviction`.
 */
@Injectable()
export class PushWorker implements OnModuleInit, OnModuleDestroy {
  private connection: Redis | undefined;
  private worker: Worker | undefined;
  private lastErrorLogAt = 0;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(PushProcessor) private readonly processor: PushProcessor,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onModuleInit(): void {
    const connection = new Redis(this.config.get('REDIS_URL'), { maxRetriesPerRequest: null });
    // An unhandled 'error' event would end the process.
    connection.on('error', (error) => this.logRedisError(error));
    this.connection = connection;

    this.worker = new Worker(PUSH_QUEUE, (job) => this.processor.handle(job.data), {
      connection,
      concurrency: 5,
    });
    this.worker.on('error', (error) => this.logRedisError(error));
    this.worker.on('failed', (job, error) => {
      const code = error instanceof PushDeliveryError ? error.code : error.name;
      const final = job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1);
      // The device id and the error code: never the token, never the payload.
      this.logger.warn(
        { jobId: job?.id, attempt: job?.attemptsMade, code },
        final ? 'push could not be delivered, giving up' : 'push delivery failed, will retry',
      );
    });
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.race([
      this.worker?.close().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 2_000)),
    ]);
    this.connection?.disconnect();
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
