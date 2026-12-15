import { Inject, Injectable } from '@nestjs/common';
import { Emitter } from '@socket.io/redis-emitter';
import type { Logger } from 'pino';
import { LOGGER } from '../../common/logger.module.js';
import { RedisService } from '../../common/redis/redis.service.js';
import { deviceRoom, userRoom } from './rooms.js';

/**
 * The API (and worker) process's handle on the realtime process: "close these sockets now".
 *
 * It publishes through Redis with the Socket.IO emitter; every realtime instance that holds a
 * matching socket receives the request through its Redis adapter and closes it. The API process
 * never holds a socket itself.
 *
 * It is called AFTER the database change that makes the closing necessary (removal, logout, reuse
 * detection, deletion), and it never throws. A failed publish is logged and nothing else: the
 * database is already authoritative, the realtime process re-checks every device at its next
 * heartbeat (at most about 80 s), and every new handshake is refused. Throwing here would turn a
 * Redis blip into a failed request for something that has already happened.
 */
@Injectable()
export class RealtimeService {
  private readonly emitter: Emitter;
  /**
   * Where the wrapper below records the publishes of the call in progress. The emitter discards
   * the promise of each publish, and a rejected one would end the process, so they are kept here.
   */
  private collecting: Promise<unknown>[] | undefined;

  constructor(
    @Inject(RedisService) redis: RedisService,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {
    // The emitter calls `publish` and ignores the result: a rejected publish (Redis down, with the
    // fail-fast client) would be an unhandled rejection, which ends the process. This wrapper keeps
    // the promise so `run` can await it, and marks it handled.
    const publisher = {
      publish: (channel: string | Buffer, message: string | Buffer): Promise<number> => {
        const published = redis.client.publish(channel, message);
        // Handled here, so that a failure is never an unhandled rejection; `run` still sees it.
        published.catch(() => undefined);
        this.collecting?.push(published);
        return published;
      },
    };
    this.emitter = new Emitter(publisher);
  }

  /** Disconnect every socket of the user (account deletion, suspension). */
  disconnectUser(userId: string): Promise<void> {
    return this.run('user', () => this.emitter.in(userRoom(userId)).disconnectSockets(true));
  }

  /** Disconnect the sockets of one device (logout, refresh-token reuse, device removal). */
  disconnectDevice(deviceId: string): Promise<void> {
    return this.run('device', () => this.emitter.in(deviceRoom(deviceId)).disconnectSockets(true));
  }

  private async run(target: 'user' | 'device', publish: () => void): Promise<void> {
    const published: Promise<unknown>[] = [];
    try {
      // The emitter publishes synchronously inside `publish()`, so nothing else can interleave.
      this.collecting = published;
      publish();
      this.collecting = undefined;
      await Promise.all(published);
    } catch (error) {
      this.collecting = undefined;
      this.logger.warn(
        { target, code: (error as NodeJS.ErrnoException).code ?? 'unknown' },
        'could not publish a socket disconnect; the realtime process will catch up at the next heartbeat',
      );
    }
  }
}
