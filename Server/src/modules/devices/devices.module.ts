import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { IntegrityModule } from '../integrity/integrity.module.js';
import { PresenceModule } from '../realtime/presence.module.js';
import { RealtimeBridgeModule } from '../realtime/realtime-bridge.module.js';
import { DeviceStatusModule } from './device-status.module.js';
import { DevicesController } from './devices.controller.js';
import { DevicesService } from './devices.service.js';
import { PUBLIC_ID_GENERATOR, newPublicId } from './public-id.js';

/** The device registry of the API process (register, list, rename, remove, push token). */
@Module({
  imports: [
    AuthModule,
    IntegrityModule,
    AuditModule,
    RealtimeBridgeModule,
    DeviceStatusModule,
    PresenceModule,
  ],
  controllers: [DevicesController],
  providers: [DevicesService, { provide: PUBLIC_ID_GENERATOR, useValue: () => newPublicId() }],
  exports: [DevicesService],
})
export class DevicesModule {}
