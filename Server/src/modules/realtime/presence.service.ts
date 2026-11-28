import { Inject, Injectable } from '@nestjs/common';
import { RedisService } from '../../common/redis/redis.service.js';

/** A device is online while at least one of its sockets sent a heartbeat in the last 60 s. */
export const PRESENCE_TTL_MS = 60_000;

const presenceKey = (deviceId: string): string => `presence:${deviceId}`;
const socketKey = (socketId: string): string => `socket:${socketId}`;

/**
 * The scripts read Redis's own clock (TIME), so several realtime instances never disagree about
 * "60 s ago" and a host with a wrong clock cannot make a device look online or offline. Every
 * script is one atomic step, which is what makes "the last socket left" a safe thing to ask when
 * two instances disconnect at the same moment.
 *
 * `presence:{deviceId}` is a sorted set: member = socket id, score = its last heartbeat (ms).
 * Stale members are dropped on every call, so a crashed instance heals itself, and the key's own
 * TTL removes the set when nothing refreshes it.
 */
const NOW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

/** Connect and heartbeat. Returns how many live sockets the device had BEFORE this call. */
const TOUCH_SCRIPT = `${NOW}
local ttl = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', string.format('%.0f', now - ttl))
local before = redis.call('ZCARD', KEYS[1])
redis.call('ZADD', KEYS[1], string.format('%.0f', now), ARGV[1])
redis.call('PEXPIRE', KEYS[1], ttl)
redis.call('SET', KEYS[2], ARGV[3], 'PX', ttl)
return before
`;

/** Disconnect. Returns how many live sockets the device has left. */
const LEAVE_SCRIPT = `${NOW}
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', string.format('%.0f', now - tonumber(ARGV[2])))
redis.call('DEL', KEYS[2])
return redis.call('ZCARD', KEYS[1])
`;

/** Read. Returns how many live sockets the device has. */
const COUNT_SCRIPT = `${NOW}
return redis.call('ZCOUNT', KEYS[1], '(' .. string.format('%.0f', now - tonumber(ARGV[1])), '+inf')
`;

export type PresenceStatus = 'online' | 'offline';

/**
 * Which devices are online. Written by the realtime process (connect, heartbeat, disconnect) and
 * read by the API (`GET /api/devices`) and, from Phase 4, by the session service.
 *
 * Every method rejects when Redis cannot answer. Callers decide what that means: the device list
 * shows `unknown`, the socket is closed so the app reconnects.
 */
@Injectable()
export class PresenceService {
  constructor(@Inject(RedisService) private readonly redis: RedisService) {}

  /** A socket connected. `cameOnline` is true when it is the device's first live socket. */
  async markConnected(
    actor: { userId: string; deviceId: string },
    socketId: string,
  ): Promise<{ cameOnline: boolean }> {
    return { cameOnline: (await this.touch(actor, socketId)) === 0 };
  }

  /**
   * A heartbeat. `cameOnline` is true when the device had no live socket (its presence expired
   * while this socket was still open), so the caller announces it again.
   */
  async heartbeat(
    actor: { userId: string; deviceId: string },
    socketId: string,
  ): Promise<{ cameOnline: boolean }> {
    return { cameOnline: (await this.touch(actor, socketId)) === 0 };
  }

  /** A socket left. `wentOffline` is true only when it was the device's last live socket. */
  async markDisconnected(deviceId: string, socketId: string): Promise<{ wentOffline: boolean }> {
    const remaining = await this.redis.client.eval(
      LEAVE_SCRIPT,
      2,
      presenceKey(deviceId),
      socketKey(socketId),
      socketId,
      String(PRESENCE_TTL_MS),
    );
    return { wentOffline: remaining === 0 };
  }

  /** Online or offline for each device. Rejects if Redis cannot answer for any of them. */
  async statuses(deviceIds: readonly string[]): Promise<Map<string, PresenceStatus>> {
    const result = new Map<string, PresenceStatus>();
    if (deviceIds.length === 0) return result;

    const pipeline = this.redis.client.pipeline();
    for (const deviceId of deviceIds) {
      pipeline.eval(COUNT_SCRIPT, 1, presenceKey(deviceId), String(PRESENCE_TTL_MS));
    }
    const replies = await pipeline.exec();
    if (replies === null) throw new Error('presence pipeline did not run');

    deviceIds.forEach((deviceId, index) => {
      const reply = replies[index];
      if (reply === undefined || reply[0] !== null || typeof reply[1] !== 'number') {
        throw new Error('presence lookup failed');
      }
      result.set(deviceId, reply[1] > 0 ? 'online' : 'offline');
    });
    return result;
  }

  private async touch(
    actor: { userId: string; deviceId: string },
    socketId: string,
  ): Promise<number> {
    const before = await this.redis.client.eval(
      TOUCH_SCRIPT,
      2,
      presenceKey(actor.deviceId),
      socketKey(socketId),
      socketId,
      String(PRESENCE_TTL_MS),
      JSON.stringify({ userId: actor.userId, deviceId: actor.deviceId }),
    );
    if (typeof before !== 'number') throw new Error('unexpected presence script reply');
    return before;
  }
}
