import { Controller, Header, HttpCode, Inject, Post } from '@nestjs/common';
import { CurrentActor, type Actor } from '../../common/guards/actor.js';
import type { components } from '../../generated/openapi.js';
import { TicketService } from './ticket.service.js';

/** API process only. Protected by the global AuthGuard like every other route. */
@Controller('api/realtime')
export class TicketController {
  constructor(@Inject(TicketService) private readonly tickets: TicketService) {}

  @Post('ticket')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  create(@CurrentActor() actor: Actor): Promise<components['schemas']['RealtimeTicket']> {
    return this.tickets.create(actor);
  }
}
