import { Inject, Injectable } from '@nestjs/common';
import { requireDeviceId, type Actor } from '../../common/guards/actor.js';
import { RateLimitService } from '../../common/rate-limit/rate-limit.service.js';
import { TicketStore } from './ticket.store.js';

@Injectable()
export class TicketService {
  constructor(
    @Inject(TicketStore) private readonly tickets: TicketStore,
    @Inject(RateLimitService) private readonly rateLimit: RateLimitService,
  ) {}

  /**
   * A ticket for the caller's own device. Needs a device-bound access token (the guard has already
   * checked that the device was not removed). 20 per minute per device: a healthy app asks once
   * per (re)connect.
   */
  async create(actor: Actor): Promise<{ ticket: string }> {
    const deviceId = requireDeviceId(actor);
    await this.rateLimit.consume('realtime-ticket:device', deviceId, 20, 60);
    return { ticket: await this.tickets.issue({ userId: actor.userId, deviceId }) };
  }
}
