import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { z } from 'zod';
import { newOpaqueToken, sha256Hex } from '../../common/crypto.js';
import { AppException } from '../../common/errors/app.exception.js';
import { LOGGER } from '../../common/logger.module.js';
import { RedisService } from '../../common/redis/redis.service.js';

/** A ticket is valid for 30 s: just long enough to open the socket it was fetched for. */
export const TICKET_TTL_SECONDS = 30;

/** 32 random bytes, base64url: exactly what `newOpaqueToken()` returns. */
export const TICKET_FORMAT = /^[A-Za-z0-9_-]{43}$/;

const TicketSchema = z.strictObject({ userId: z.uuid(), deviceId: z.uuid() });
export type TicketClaim = z.infer<typeof TicketSchema>;

/**
 * Redis keys carry the SHA-256 of the ticket, not the ticket: a live ticket then never shows up in
 * a key listing, a SLOWLOG entry or a monitoring dump, only in the one `GETDEL` that consumes it.
 */
const keyFor = (ticket: string): string => `ws-ticket:${sha256Hex(ticket)}`;

/**
 * Single-use tickets for the Socket.IO handshake. The API issues them (`POST /api/realtime/ticket`),
 * the realtime process consumes them. A ticket is bound to the user and device of the access token
 * that asked for it, so the socket's identity never comes from anything the client sends later.
 */
@Injectable()
export class TicketStore {
  constructor(
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /** Issues a ticket for this identity. Redis down: `503` (fail closed, the app retries). */
  async issue(claim: TicketClaim): Promise<string> {
    const ticket = newOpaqueToken();
    try {
      await this.redis.client.set(
        keyFor(ticket),
        JSON.stringify(claim),
        'EX',
        TICKET_TTL_SECONDS,
        'NX',
      );
    } catch (error) {
      this.logger.warn({ code: (error as NodeJS.ErrnoException).code }, 'ticket store unavailable');
      throw AppException.serviceUnavailable();
    }
    return ticket;
  }

  /**
   * Consumes a ticket. `GETDEL` is atomic, so of two handshakes with the same ticket exactly one
   * gets the identity. Unknown, expired, already used and malformed are all `null`: the caller
   * cannot tell them apart. Throws when Redis cannot answer (the handshake then fails closed).
   */
  async consume(ticket: string): Promise<TicketClaim | null> {
    if (!TICKET_FORMAT.test(ticket)) return null;
    const raw = await this.redis.client.getdel(keyFor(ticket));
    if (raw === null) return null;
    try {
      return TicketSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }
}
