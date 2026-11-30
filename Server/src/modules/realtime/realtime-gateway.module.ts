import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { DeviceStatusModule } from '../devices/device-status.module.js';
import { UserStatusModule } from '../users/user-status.module.js';
import { RealtimeGateway } from './gateway/realtime.gateway.js';
import { PresenceModule } from './presence.module.js';
import { TicketStoreModule } from './ticket-store.module.js';

/**
 * The Socket.IO server. REALTIME PROCESS ONLY: it has no controllers, so the process's HTTP port
 * keeps serving nothing but /health and /ready next to the websocket.
 */
@Module({
  imports: [TicketStoreModule, DeviceStatusModule, UserStatusModule, PresenceModule, AuditModule],
  providers: [RealtimeGateway],
  exports: [RealtimeGateway],
})
export class RealtimeGatewayModule {}
