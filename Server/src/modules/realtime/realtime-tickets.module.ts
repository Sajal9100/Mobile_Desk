import { Module } from '@nestjs/common';
import { TicketStoreModule } from './ticket-store.module.js';
import { TicketController } from './ticket.controller.js';
import { TicketService } from './ticket.service.js';

/**
 * `POST /api/realtime/ticket`. API process only: it must never be imported by the realtime
 * process, whose HTTP port has no global AuthGuard.
 */
@Module({
  imports: [TicketStoreModule],
  controllers: [TicketController],
  providers: [TicketService],
})
export class RealtimeTicketsModule {}
