import { Module } from '@nestjs/common';
import { TicketStore } from './ticket.store.js';

/** The ticket store alone, for both the API (issues) and the realtime process (consumes). */
@Module({ providers: [TicketStore], exports: [TicketStore] })
export class TicketStoreModule {}
